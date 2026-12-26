// klein-screen: one Wayland screen, driven by a person elsewhere.
//
// ScreenHost (packages/computer/src/remote) runs one per open session, or with
// --status to ask what there is. docs/remote-control-internals.md has the
// protocol: a JSON object per line on stdin, records of kind, length and
// payload on stdout, diagnostics (never anything typed) on stderr.
//
// A single loop watches the compositor, stdin, stdout and ffmpeg's pipes.
// Nothing in it waits, except for the few milliseconds of converting a picture.
//
// It runs in a child process. Compositors don't let go of what a virtual
// keyboard held when its owner dies (Hyprland repeats the key for ever), so
// the parent waits, and cleans up after a child that was killed.
//
//   klein-screen            a session: `start` is the first line
//   klein-screen --status   one status record, then exit
//
// Environment: KLEIN_FFMPEG (which ffmpeg), KLEIN_SCREEN_ENCODER (only this
// encoder), KLEIN_SCREEN_LOCK (the command that locks this desktop),
// KLEIN_SCREEN_STATS=1 (timings on stderr).

#include <errno.h>
#include <fcntl.h>
#include <math.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#include <linux/input-event-codes.h>
#include <wayland-client.h>

#include "ext-image-capture-source-v1-client-protocol.h"
#include "ext-image-copy-capture-v1-client-protocol.h"
#include "hyprland-lock-notify-v1-client-protocol.h"
#include "screen.h"
#include "virtual-keyboard-unstable-v1-client-protocol.h"
#include "wlr-output-power-management-unstable-v1-client-protocol.h"
#include "wlr-screencopy-unstable-v1-client-protocol.h"
#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"
#include "xdg-output-unstable-v1-client-protocol.h"

#define MS 1000ull
#define MAX_IN_ENCODER 2
#define REFINE_FRAMES 24
#define REFINE_EVERY (30 * MS)
#define MAX_LINE (256 * 1024)
#define NEVER UINT64_MAX
// How long a lock screen may take to accept a password. It says nothing about
// a wrong one, so the person hears of that after CHECKING; what comes later
// still reaches them as the state.
#define ACCEPTING (6000 * MS)
#define CHECKING_FOR (3000 * MS)

extern char **environ;

// ---- small things ---------------------------------------------------------------

uint64_t now_us(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint64_t)ts.tv_sec * 1000000 + (uint64_t)ts.tv_nsec / 1000;
}

static uint32_t now_ms(void) { return (uint32_t)(now_us() / 1000); }

void note(const char *fmt, ...) {
  va_list args;
  va_start(args, fmt);
  fputs("klein-screen: ", stderr);
  vfprintf(stderr, fmt, args);
  fputc('\n', stderr);
  va_end(args);
}

void out_of_memory(void) {
  note("out of memory");
  exit(3);
}

void *must(void *pointer) {
  if (!pointer) out_of_memory();
  return pointer;
}

// Frees memory that may hold something typed.
static void forget(void *memory, size_t size) {
  if (memory) explicit_bzero(memory, size);
  free(memory);
}

struct buffer {
  char *data;
  size_t size, room;
};

static void append(struct buffer *b, const void *data, size_t size) {
  if (b->size + size + 1 > b->room) {
    b->room = (b->size + size + 1) * 2;
    b->data = must(realloc(b->data, b->room));
  }
  if (size) memcpy(b->data + b->size, data, size);
  b->size += size;
  b->data[b->size] = '\0';
}

__attribute__((format(printf, 2, 3))) static void print(struct buffer *b, const char *fmt, ...) {
  char text[1024];
  va_list args;
  va_start(args, fmt);
  int n = vsnprintf(text, sizeof text, fmt, args);
  va_end(args);
  append(b, text, n < (int)sizeof text ? (size_t)n : sizeof text - 1);
}

static void print_string(struct buffer *b, const char *value) {
  append(b, "\"", 1);
  for (const unsigned char *c = (const unsigned char *)value; *c; c++) {
    if (*c == '"' || *c == '\\') print(b, "\\%c", *c);
    else if (*c < 32) print(b, "\\u%04x", *c);
    else append(b, c, 1);
  }
  append(b, "\"", 1);
}

// ---- JSON lines -----------------------------------------------------------------
//
// Commands are flat objects of strings, numbers and booleans.

struct field {
  char *key, *text;
  double number;
  bool truth;
};

struct command {
  struct field fields[12];
  int count;
  char *line;  // the keys and strings point into it
  size_t size;
};

static void put_utf8(char **to, uint32_t c) {
  char *o = *to;
  if (c < 0x80) *o++ = (char)c;
  else if (c < 0x800) {
    *o++ = (char)(0xc0 | c >> 6);
    *o++ = (char)(0x80 | (c & 63));
  } else if (c < 0x10000) {
    *o++ = (char)(0xe0 | c >> 12);
    *o++ = (char)(0x80 | (c >> 6 & 63));
    *o++ = (char)(0x80 | (c & 63));
  } else {
    *o++ = (char)(0xf0 | c >> 18);
    *o++ = (char)(0x80 | (c >> 12 & 63));
    *o++ = (char)(0x80 | (c >> 6 & 63));
    *o++ = (char)(0x80 | (c & 63));
  }
  *to = o;
}

static bool hex4(const char *at, uint32_t *out) {
  *out = 0;
  for (int i = 0; i < 4; i++) {
    char c = at[i];
    int digit = c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1;
    if (digit < 0) return false;
    *out = *out << 4 | (uint32_t)digit;
  }
  return true;
}

// Decodes a string in place; `*at` is on its opening quote and ends up after the closing one.
static char *json_string(char **at) {
  char *in = *at + 1, *start = in, *out = in;
  while (*in && *in != '"') {
    if (*in != '\\') {
      *out++ = *in++;
      continue;
    }
    in++;
    uint32_t c;
    switch (*in++) {
      case 'n': *out++ = '\n'; break;
      case 't': *out++ = '\t'; break;
      case 'r': *out++ = '\r'; break;
      case 'b': *out++ = '\b'; break;
      case 'f': *out++ = '\f'; break;
      case '"': *out++ = '"'; break;
      case '\\': *out++ = '\\'; break;
      case '/': *out++ = '/'; break;
      case 'u': {
        if (!hex4(in, &c)) return NULL;
        in += 4;
        uint32_t low;
        if (c >= 0xd800 && c < 0xdc00 && in[0] == '\\' && in[1] == 'u' && hex4(in + 2, &low) && low >= 0xdc00 && low < 0xe000) {
          c = 0x10000 + ((c - 0xd800) << 10) + (low - 0xdc00);
          in += 6;
        }
        // A lone surrogate, or a NUL that would end the text early.
        if ((c >= 0xd800 && c < 0xe000) || c == 0) c = 0xfffd;
        put_utf8(&out, c);
        break;
      }
      default: return NULL;
    }
  }
  if (*in != '"') return NULL;
  *out = '\0';
  *at = in + 1;
  return start;
}

static char *spaces(char *at) {
  while (*at == ' ' || *at == '\t' || *at == '\r') at++;
  return at;
}

static bool parse_command(struct command *c) {
  char *at = spaces(c->line);
  c->count = 0;
  if (*at++ != '{') return false;
  at = spaces(at);
  if (*at == '}') return true;
  for (;;) {
    if (*at != '"' || c->count == (int)(sizeof c->fields / sizeof *c->fields)) return false;
    struct field *f = &c->fields[c->count++];
    *f = (struct field){0};
    if (!(f->key = json_string(&at))) return false;
    at = spaces(at);
    if (*at++ != ':') return false;
    at = spaces(at);
    if (*at == '"') {
      if (!(f->text = json_string(&at))) return false;
    } else if (strncmp(at, "true", 4) == 0) {
      f->truth = true;
      at += 4;
    } else if (strncmp(at, "false", 5) == 0) {
      at += 5;
    } else if (strncmp(at, "null", 4) == 0) {
      at += 4;
    } else {
      char *end;
      f->number = strtod(at, &end);
      if (end == at || !isfinite(f->number)) return false;
      at = end;
    }
    at = spaces(at);
    if (*at == '}') return true;
    if (*at++ != ',') return false;
    at = spaces(at);
  }
}

static const struct field *field(const struct command *c, const char *key) {
  for (int i = 0; i < c->count; i++)
    if (strcmp(c->fields[i].key, key) == 0) return &c->fields[i];
  return NULL;
}

static const char *text_of(const struct command *c, const char *key) {
  const struct field *f = field(c, key);
  return f && f->text ? f->text : "";
}

static double number_of(const struct command *c, const char *key) {
  const struct field *f = field(c, key);
  return f ? f->number : 0;
}

static bool truth_of(const struct command *c, const char *key) {
  const struct field *f = field(c, key);
  return f && f->truth;
}

// ---- stdout ---------------------------------------------------------------------

static struct buffer sending;
static size_t sent;
static bool stdout_lost;

static void flush_records(void) {
  while (sent < sending.size) {
    ssize_t n = write(STDOUT_FILENO, sending.data + sent, sending.size - sent);
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno != EAGAIN) stdout_lost = true;
      return;
    }
    sent += (size_t)n;
  }
  sending.size = sent = 0;
}

static void record(uint8_t kind, const void *head, size_t head_size, const void *data, size_t size) {
  uint32_t length = (uint32_t)(head_size + size);
  uint8_t start[5] = {kind, (uint8_t)(length >> 24), (uint8_t)(length >> 16), (uint8_t)(length >> 8), (uint8_t)length};
  append(&sending, start, 5);
  append(&sending, head, head_size);
  append(&sending, data, size);
  flush_records();
}

static void message(struct buffer *b) {
  record(2, NULL, 0, b->data, b->size);
  free(b->data);
  *b = (struct buffer){0};
}

static void say_fatal(const char *text) {
  struct buffer b = {0};
  print(&b, "{\"t\":\"fatal\",\"message\":");
  print_string(&b, text);
  print(&b, "}");
  message(&b);
}

// ---- the compositor ---------------------------------------------------------------

struct output {
  struct output *next;
  uint32_t global;
  struct wl_output *wl;
  struct zxdg_output_v1 *xdg;
  struct zwlr_output_power_v1 *power;
  char name[128], model[256];
  int x, y, width, height, transform, scale;  // width and height of the mode
  int logical_width, logical_height;
  bool off;
};

static struct wl_display *display;
static struct wl_shm *shm;
static struct wl_seat *seat;
static struct output *outputs;
static struct zxdg_output_manager_v1 *xdg_outputs;
static struct zwlr_screencopy_manager_v1 *screencopy;
static struct zwlr_virtual_pointer_manager_v1 *pointers;
static struct zwp_virtual_keyboard_manager_v1 *keyboards;
static struct zwlr_output_power_manager_v1 *powers;
static struct hyprland_lock_notifier_v1 *lock_notifier;
static struct ext_output_image_capture_source_manager_v1 *capture_sources;
static struct ext_image_copy_capture_manager_v1 *copy_captures;

static bool started, view_only, nested, locked, lock_known;

// What the parent has to know if this process dies.
static struct shared {
  bool held[256], buttons[3], began_locked, typed_while_locked, clean;
  uint64_t typed_at;  // the last time it was locked and something was typed
} *shared;
static bool displays_changed, state_changed;
static struct output *current;

static void typed_at_lock(void) {
  if (!locked) return;
  shared->typed_while_locked = true;
  shared->typed_at = now_us();
}

static bool asleep(void) { return current && current->off && !nested; }

static void output_geometry(void *data, struct wl_output *wl, int32_t x, int32_t y, int32_t pw, int32_t ph, int32_t subpixel, const char *make,
                            const char *model, int32_t transform) {
  struct output *o = data;
  o->x = x;
  o->y = y;
  o->transform = transform;
  snprintf(o->model, sizeof o->model, "%s", model ? model : "");
}

static void output_mode(void *data, struct wl_output *wl, uint32_t flags, int32_t width, int32_t height, int32_t refresh) {
  struct output *o = data;
  if (!(flags & WL_OUTPUT_MODE_CURRENT)) return;
  o->width = width;
  o->height = height;
}

static void output_done(void *data, struct wl_output *wl) { displays_changed = true; }

static void output_scale(void *data, struct wl_output *wl, int32_t factor) { ((struct output *)data)->scale = factor > 0 ? factor : 1; }

static void output_name(void *data, struct wl_output *wl, const char *name) {
  struct output *o = data;
  snprintf(o->name, sizeof o->name, "%s", name);
}

static void output_description(void *data, struct wl_output *wl, const char *description) {}

static const struct wl_output_listener output_listener = {
    .geometry = output_geometry,
    .mode = output_mode,
    .done = output_done,
    .scale = output_scale,
    .name = output_name,
    .description = output_description,
};

static void xdg_position(void *data, struct zxdg_output_v1 *xdg, int32_t x, int32_t y) {
  struct output *o = data;
  o->x = x;
  o->y = y;
}

static void xdg_size(void *data, struct zxdg_output_v1 *xdg, int32_t width, int32_t height) {
  struct output *o = data;
  o->logical_width = width;
  o->logical_height = height;
  displays_changed = true;
}

static void xdg_done(void *data, struct zxdg_output_v1 *xdg) {}
static void xdg_text(void *data, struct zxdg_output_v1 *xdg, const char *text) {}

static const struct zxdg_output_v1_listener xdg_listener = {
    .logical_position = xdg_position,
    .logical_size = xdg_size,
    .done = xdg_done,
    .name = xdg_text,
    .description = xdg_text,
};

static void power_mode(void *data, struct zwlr_output_power_v1 *power, uint32_t mode) {
  struct output *o = data;
  o->off = mode == ZWLR_OUTPUT_POWER_V1_MODE_OFF;
  state_changed = true;
}

static void power_failed(void *data, struct zwlr_output_power_v1 *power) {
  struct output *o = data;
  zwlr_output_power_v1_destroy(power);
  o->power = NULL;
  o->off = false;
  state_changed = true;
}

static const struct zwlr_output_power_v1_listener power_listener = {.mode = power_mode, .failed = power_failed};

static void on_locked(void *data, struct hyprland_lock_notification_v1 *notification) {
  locked = true;
  state_changed = true;
}

static void on_unlocked(void *data, struct hyprland_lock_notification_v1 *notification) {
  locked = false;
  state_changed = true;
}

static const struct hyprland_lock_notification_v1_listener lock_listener = {.locked = on_locked, .unlocked = on_unlocked};

static void output_extras(struct output *o) {
  if (xdg_outputs && !o->xdg) {
    o->xdg = zxdg_output_manager_v1_get_xdg_output(xdg_outputs, o->wl);
    zxdg_output_v1_add_listener(o->xdg, &xdg_listener, o);
  }
  if (powers && !o->power) {
    o->power = zwlr_output_power_manager_v1_get_output_power(powers, o->wl);
    zwlr_output_power_v1_add_listener(o->power, &power_listener, o);
  }
}

static void registry_global(void *data, struct wl_registry *registry, uint32_t name, const char *interface, uint32_t version) {
#define BIND(variable, type, most) \
  if (!variable && strcmp(interface, type##_interface.name) == 0) variable = wl_registry_bind(registry, name, &type##_interface, version < most ? version : most)
  BIND(shm, wl_shm, 1);
  BIND(seat, wl_seat, 1);
  BIND(xdg_outputs, zxdg_output_manager_v1, 3);
  BIND(screencopy, zwlr_screencopy_manager_v1, 3);
  BIND(keyboards, zwp_virtual_keyboard_manager_v1, 1);
  BIND(powers, zwlr_output_power_manager_v1, 1);
  BIND(lock_notifier, hyprland_lock_notifier_v1, 1);
  BIND(capture_sources, ext_output_image_capture_source_manager_v1, 1);
  BIND(copy_captures, ext_image_copy_capture_manager_v1, 1);
  BIND(pointers, zwlr_virtual_pointer_manager_v1, 2);
#undef BIND
  if (strcmp(interface, wl_output_interface.name) == 0) {
    struct output *o = must(calloc(1, sizeof *o)), **last = &outputs;
    o->global = name;
    o->scale = 1;
    snprintf(o->name, sizeof o->name, "output-%u", name);
    o->wl = wl_registry_bind(registry, name, &wl_output_interface, version < 4 ? version : 4);
    wl_output_add_listener(o->wl, &output_listener, o);
    while (*last) last = &(*last)->next;
    *last = o;
    if (started) output_extras(o);
  }
}

static void output_gone(struct output *o);

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {
  for (struct output **at = &outputs; *at; at = &(*at)->next) {
    struct output *o = *at;
    if (o->global != name) continue;
    *at = o->next;
    output_gone(o);
    if (o->xdg) zxdg_output_v1_destroy(o->xdg);
    if (o->power) zwlr_output_power_v1_destroy(o->power);
    wl_output_destroy(o->wl);
    free(o);
    displays_changed = true;
    return;
  }
}

static const struct wl_registry_listener registry_listener = {.global = registry_global, .global_remove = registry_global_remove};

static void logical_size(const struct output *o, int *width, int *height) {
  bool sideways = o->transform & 1;
  *width = o->logical_width > 0 ? o->logical_width : (sideways ? o->height : o->width) / o->scale;
  *height = o->logical_height > 0 ? o->logical_height : (sideways ? o->width : o->height) / o->scale;
}

static struct output *primary_output(void) {
  for (struct output *o = outputs; o; o = o->next)
    if (o->width > 0 && o->x == 0 && o->y == 0) return o;
  for (struct output *o = outputs; o; o = o->next)
    if (o->width > 0) return o;
  return NULL;
}

static void print_displays(struct buffer *b) {
  print(b, "\"displays\":[");
  bool first = true;
  struct output *primary = primary_output();
  for (struct output *o = outputs; o; o = o->next) {
    if (o->width <= 0) continue;
    int width, height;
    logical_size(o, &width, &height);
    print(b, "%s{\"id\":", first ? "" : ",");
    print_string(b, o->name);
    print(b, ",\"name\":");
    // What wlroots calls one that doesn't say.
    print_string(b, o->model[0] && strcmp(o->model, "Unknown") != 0 ? o->model : o->name);
    print(b, ",\"width\":%d,\"height\":%d,\"scale\":%.4g,\"primary\":%s}", width, height, (double)(o->transform & 1 ? o->height : o->width) / width,
          o == primary ? "true" : "false");
    first = false;
  }
  print(b, "]");
}

// ---- Hyprland's own socket -----------------------------------------------------------

static bool ask_hyprland(const char *request, char *reply, size_t size) {
  const char *signature = getenv("HYPRLAND_INSTANCE_SIGNATURE"), *runtime = getenv("XDG_RUNTIME_DIR");
  if (!signature || !*signature || strchr(signature, '/') || !runtime) return false;
  struct sockaddr_un address = {.sun_family = AF_UNIX};
  if (snprintf(address.sun_path, sizeof address.sun_path, "%s/hypr/%s/.socket.sock", runtime, signature) >= (int)sizeof address.sun_path) return false;
  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return false;
  struct timeval patience = {.tv_usec = 500000};
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &patience, sizeof patience);
  size_t used = 0;
  bool ok = connect(fd, (struct sockaddr *)&address, sizeof address) == 0 && write(fd, request, strlen(request)) == (ssize_t)strlen(request);
  while (ok && used + 1 < size) {
    ssize_t n = read(fd, reply + used, size - 1 - used);
    if (n <= 0) break;
    used += (size_t)n;
  }
  reply[used] = '\0';
  close(fd);
  return ok && used > 0;
}

// The monitor the person was using.
static struct output *focused_output(void) {
  static char reply[65536];
  char name[128] = "";
  if (!ask_hyprland("monitors", reply, sizeof reply)) return NULL;
  for (char *save, *line = strtok_r(reply, "\n", &save); line; line = strtok_r(NULL, "\n", &save)) {
    sscanf(line, "Monitor %127s", name);
    if (!strstr(line, "focused: yes")) continue;
    for (struct output *o = outputs; o; o = o->next)
      if (o->width > 0 && strcmp(o->name, name) == 0) return o;
  }
  return NULL;
}

// Hyprland multiplies what a finger scrolls by the person's touchpad setting,
// which is about their touchpad, not about a phone.
static double finger_factor(void) {
  static double factor = 0;
  if (factor > 0) return factor;
  char reply[1024];
  factor = 1;
  if (ask_hyprland("j/getoption input:touchpad:scroll_factor", reply, sizeof reply)) {
    char *at = strstr(reply, "\"float\":");
    double value = at ? strtod(at + 8, NULL) : 0;
    if (value > 0.01 && value < 100) factor = value;
  }
  return factor;
}

// ---- the picture ----------------------------------------------------------------------

struct shot {
  struct zwlr_screencopy_frame_v1 *frame;
  int into;  // the buffer it is copied to, -1 before that is known
  bool damage, y_invert;
  uint64_t asked;
};

static struct {
  struct wl_buffer *wl[3];
  uint8_t *data[3];
  size_t size;
  uint32_t format;
  struct layout layout;
} buffers;

// `latest` is the newest capture, `base` the one `nv12` was made from.
static int latest = -1, base = -1;
static struct shot live, check;
// Compositors may draw the pointer into everything they show (Hyprland does on
// some NVIDIA machines), so it can't be left out of the picture.
static bool pointer_in_picture;
static uint64_t last_ready, captured, retry_capture;
static bool stalled;
static uint64_t waiting_since;

static struct scaler *scaler;
static uint8_t *nv12;
static int out_width, out_height;
static int view_width, view_height, view_fps = 60, kbps = 10000;
static uint64_t view_changed, start_time;
static bool fresh_picture, want_key = true;
static int refine_left;
static uint64_t refine_at = NEVER, check_at = NEVER, last_sent;

static struct encoder *encoder, *next_encoder;
static int encoder_failures;
static long credits;
static uint32_t sequence;
static struct flight {
  uint32_t time;
  uint64_t captured, sent;
  bool refine;
} in_flight[4];
static unsigned flight_in, flight_out;

static struct {
  bool on;
  uint64_t frames, bytes, convert, encode, total, worst, captures, unchanged, copy;
} stats;

// ffmpeg is still being handed `nv12`, which must not change meanwhile.
static bool picture_busy(void) { return encoder && encoder_writing(encoder); }

static int free_buffer(void) {
  for (int i = 0; i < 3; i++)
    if (i != latest && i != base && i != live.into && i != check.into) return i;
  return -1;
}

static void drop_shot(struct shot *s) {
  if (s->frame) zwlr_screencopy_frame_v1_destroy(s->frame);
  *s = (struct shot){.into = -1};
}

static void drop_buffers(void) {
  for (int i = 0; i < 3; i++) {
    if (buffers.wl[i]) wl_buffer_destroy(buffers.wl[i]);
    if (buffers.data[i]) munmap(buffers.data[i], buffers.size);
    buffers.wl[i] = NULL;
    buffers.data[i] = NULL;
  }
  buffers.size = 0;
  latest = base = -1;
}

static bool known_format(uint32_t format, enum pixels *pixels) {
  switch (format) {
    case WL_SHM_FORMAT_XRGB8888: case WL_SHM_FORMAT_ARGB8888: *pixels = PIXELS_BGRX; return true;
    case WL_SHM_FORMAT_XBGR8888: case WL_SHM_FORMAT_ABGR8888: *pixels = PIXELS_RGBX; return true;
    case WL_SHM_FORMAT_XRGB2101010: case WL_SHM_FORMAT_ARGB2101010: *pixels = PIXELS_XRGB30; return true;
    case WL_SHM_FORMAT_XBGR2101010: case WL_SHM_FORMAT_ABGR2101010: *pixels = PIXELS_XBGR30; return true;
    // Named by their bits, so the first byte is the last letter.
    case WL_SHM_FORMAT_RGB888: *pixels = PIXELS_BGR24; return true;
    case WL_SHM_FORMAT_BGR888: *pixels = PIXELS_RGB24; return true;
    default: return false;
  }
}

static struct wl_buffer *shm_buffer(int width, int height, int stride, uint32_t format, uint8_t **data) {
  size_t size = (size_t)stride * height;
  int fd = memfd_create("klein-screen", MFD_CLOEXEC);
  if (fd < 0 || ftruncate(fd, (off_t)size) != 0) out_of_memory();
  *data = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (*data == MAP_FAILED) out_of_memory();
  struct wl_shm_pool *pool = wl_shm_create_pool(shm, fd, (int32_t)size);
  struct wl_buffer *buffer = wl_shm_pool_create_buffer(pool, 0, width, height, stride, format);
  wl_shm_pool_destroy(pool);
  close(fd);
  return buffer;
}

static void frame_buffer(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t format, uint32_t width, uint32_t height, uint32_t stride) {
  enum pixels pixels;
  if (!known_format(format, &pixels)) {
    note("can't read pictures of format 0x%x", format);
    return;
  }
  size_t size = (size_t)stride * height;
  if (buffers.size != size || buffers.format != format || buffers.layout.width != (int)width || buffers.layout.height != (int)height) {
    // A new resolution. The other shot, if any, was for the old one.
    drop_shot(data == &live ? &check : &live);
    drop_buffers();
    buffers.size = size;
    buffers.format = format;
    buffers.layout = (struct layout){.pixels = pixels, .width = (int)width, .height = (int)height, .stride = (int)stride};
    for (int i = 0; i < 3; i++) buffers.wl[i] = shm_buffer((int)width, (int)height, (int)stride, format, &buffers.data[i]);
  }
}

static void take_shot(struct shot *s) {
  s->into = buffers.size ? free_buffer() : -1;
  if (s->into < 0) {
    drop_shot(s);
    retry_capture = now_us() + 250 * MS;
    return;
  }
  if (s->damage) zwlr_screencopy_frame_v1_copy_with_damage(s->frame, buffers.wl[s->into]);
  else zwlr_screencopy_frame_v1_copy(s->frame, buffers.wl[s->into]);
}

static void frame_buffer_done(void *data, struct zwlr_screencopy_frame_v1 *frame) { take_shot(data); }

static void frame_dmabuf(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t format, uint32_t width, uint32_t height) {}

static void frame_flags(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t flags) {
  ((struct shot *)data)->y_invert = flags & ZWLR_SCREENCOPY_FRAME_V1_FLAGS_Y_INVERT;
}

static void frame_flags_ignored(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t flags) {}

static void frame_damage(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t x, uint32_t y, uint32_t width, uint32_t height) {}

static void say_stalled(const char *why) {
  if (stalled == (why != NULL)) return;
  stalled = why != NULL;
  struct buffer b = {0};
  print(&b, "{\"t\":\"stalled\"");
  if (why) {
    print(&b, ",\"message\":");
    print_string(&b, why);
  }
  print(&b, "}");
  message(&b);
}

// How the buffer is turned. wlroots hands out what the display is sent, Hyprland an upright picture.
static int picture_transform(void) {
  if (current->transform & 1 && current->width != current->height) return buffers.layout.width == current->width ? current->transform : 0;
  return lock_notifier ? 0 : current->transform;
}

static void frame_ready(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t hi, uint32_t lo, uint32_t nsec) {
  struct shot *s = data;
  latest = s->into;
  // The transform can change without the size doing so.
  int transform = current ? picture_transform() : 0;
  if (buffers.layout.y_invert != s->y_invert || buffers.layout.transform != transform) {
    buffers.layout.y_invert = s->y_invert;
    buffers.layout.transform = transform;
    base = -1;
  }
  captured = last_ready = now_us();
  stats.captures++;
  if (!s->damage) stats.copy += captured - s->asked;
  waiting_since = 0;
  drop_shot(s);
  say_stalled(NULL);
}

static void frame_failed(void *data, struct zwlr_screencopy_frame_v1 *frame) {
  drop_shot(data);
  retry_capture = now_us() + 250 * MS;
}

static const struct zwlr_screencopy_frame_v1_listener frame_listener = {
    .buffer = frame_buffer,
    .flags = frame_flags,
    .ready = frame_ready,
    .failed = frame_failed,
    .damage = frame_damage,
    .linux_dmabuf = frame_dmabuf,
    .buffer_done = frame_buffer_done,
};

static void ask_shot(struct shot *s, bool damage) {
  *s = (struct shot){.into = -1, .damage = damage, .asked = now_us()};
  s->frame = zwlr_screencopy_manager_v1_capture_output(screencopy, pointer_in_picture, current->wl);
  zwlr_screencopy_frame_v1_add_listener(s->frame, &frame_listener, s);
  if (!waiting_since) waiting_since = s->asked;
}

static void capture(uint64_t now) {
  if (!current || asleep() || credits <= 0 || latest != base || now < retry_capture) return;
  if (!live.frame) {
    // A change in between two captures is not reported to the second one, so
    // only one that follows at once may wait for the next.
    ask_shot(&live, base >= 0 && now - last_ready < 12 * MS);
  } else if (!check.frame && live.damage && now >= check_at) {
    check_at = NEVER;
    ask_shot(&check, false);
  }
}

static void pick_size(uint64_t now) {
  if (!current) return;
  // The first `view` is on its way, and a rotation sends several.
  if (!view_width ? now < start_time + 300 * MS : now < view_changed) return;
  // Known before the first capture, so the encoder can start meanwhile.
  bool sideways = current->transform & 1;
  int width, height;
  fit(sideways ? current->height : current->width, sideways ? current->width : current->height,
      view_width ? view_width : 1920, view_height ? view_height : 1920, &width, &height);
  if (width == out_width && height == out_height) return;
  if (picture_busy()) return;
  out_width = width;
  out_height = height;
  free(nv12);
  nv12 = must(malloc((size_t)width * height * 3 / 2));
  base = -1;
  fresh_picture = false;
}

static void convert(void) {
  static struct layout scaled;
  static int scaled_width, scaled_height;
  if (latest < 0 || latest == base || !out_width || picture_busy()) return;
  if (!scaler || memcmp(&scaled, &buffers.layout, sizeof scaled) != 0 || scaled_width != out_width || scaled_height != out_height) {
    scaler_free(scaler);
    scaled = buffers.layout;
    scaled_width = out_width;
    scaled_height = out_height;
    scaler = scaler_new(&scaled, out_width, out_height);
    base = -1;
  }
  uint64_t before = now_us();
  bool changed = scaler_run(scaler, buffers.data[latest], base >= 0 ? buffers.data[base] : NULL, nv12);
  stats.convert += now_us() - before;
  base = latest;
  if (!changed) {
    stats.unchanged++;
    return;
  }
  fresh_picture = true;
  refine_left = REFINE_FRAMES;
  check_at = captured + 100 * MS;
}

// ---- encoding ---------------------------------------------------------------------------

static void on_packet(struct encoder *e, struct packet *p) {
  if (flight_out == flight_in) return;
  unsigned slot = flight_out++ % 4;
  uint64_t now = now_us();
  if (++sequence == 0) sequence = 1;
  uint32_t time = in_flight[slot].time;
  uint8_t head[16] = {1, p->keyframe, 0, 0,
                      (uint8_t)(sequence >> 24), (uint8_t)(sequence >> 16), (uint8_t)(sequence >> 8), (uint8_t)sequence,
                      (uint8_t)(time >> 24), (uint8_t)(time >> 16), (uint8_t)(time >> 8), (uint8_t)time,
                      (uint8_t)(e->width >> 8), (uint8_t)e->width, (uint8_t)(e->height >> 8), (uint8_t)e->height};
  record(1, head, sizeof head, p->data, p->size);
  // Nothing left to sharpen.
  if (in_flight[slot].refine && p->size < 1200) refine_left = 0;
  stats.frames++;
  stats.bytes += p->size;
  stats.encode += now - in_flight[slot].sent;
  if (!in_flight[slot].refine) {
    uint64_t total = now - in_flight[slot].captured;
    stats.total += total;
    if (total > stats.worst) stats.worst = total;
  }
  if (stats.on)
    note("frame %u %zu bytes%s%s, %.1f ms after its capture", sequence, p->size, p->keyframe ? ", key" : "", in_flight[slot].refine ? ", refine" : "",
         (double)(now - in_flight[slot].captured) / 1000);
}

static void drop_encoder(void) {
  // Its frames won't come: the viewer is still owed them.
  credits += flight_in - flight_out;
  flight_out = flight_in;
  encoder_stop(encoder);
  encoder = NULL;
}

__attribute__((noreturn)) static void quit(int code);

static void encoder_gone(struct encoder *e) {
  bool worked = e->warm;
  if (worked && ++encoder_failures < 4) note("%s stopped, starting it again", encoder_name(e));
  else if (!encoder_reject(e)) {
    say_fatal("This computer has no working video encoder. Installing ffmpeg with H.264 support fixes that.");
    quit(1);
  } else encoder_failures = 0;
  if (e == next_encoder) {
    encoder_stop(next_encoder);
    next_encoder = NULL;
  } else drop_encoder();
}

static bool fits(const struct encoder *e) { return e->width == out_width && e->height == out_height; }

static bool wanted(const struct encoder *e) { return fits(e) && e->kbps == kbps && e->fps == view_fps && e->clock_ms < 4000000000u; }

static void keep_encoder(uint64_t now) {
  if (encoder && encoder->in_flight > 0 && now > encoder->last_in + 2500 * MS) encoder_gone(encoder);
  // Without a display nothing is wanted, and the loop mustn't wait for it.
  if (next_encoder && !wanted(next_encoder)) {
    encoder_stop(next_encoder);
    next_encoder = NULL;
  }
  if (!out_width) return;
  if (!next_encoder && (!encoder || !wanted(encoder))) {
    // The old one goes on until the new one is up, unless the size changed.
    next_encoder = encoder_start(out_width, out_height, kbps, view_fps);
    if (!next_encoder) {
      say_fatal(encoder_available() ? "This computer has no working video encoder. Installing ffmpeg with H.264 support fixes that."
                                    : "Install ffmpeg on this computer to see its screen.");
      quit(1);
    }
  }
  if (encoder && !fits(encoder) && !encoder_writing(encoder)) drop_encoder();
  if (next_encoder && next_encoder->warm && (!encoder || (encoder->in_flight == 0 && !encoder_writing(encoder)))) {
    if (encoder) drop_encoder();
    encoder_accept(next_encoder);
    if (stats.on) note("%s up after %.0f ms, %dx%d at %d kbit/s", encoder_name(next_encoder), (double)(now - next_encoder->started) / 1000, out_width, out_height, kbps);
    encoder = next_encoder;
    next_encoder = NULL;
    want_key = true;
  }
  if (next_encoder && !next_encoder->warm && now > next_encoder->started + 2500 * MS) encoder_gone(next_encoder);
}

static uint64_t frame_interval(void) { return 1000000ull / (unsigned)view_fps - 1500; }

static void send_picture(uint64_t now) {
  if (!encoder || !fits(encoder) || base < 0 || credits <= 0 || encoder_writing(encoder) || encoder->in_flight >= MAX_IN_ENCODER) return;
  bool refine = !fresh_picture && !want_key;
  if (refine && (refine_left <= 0 || now < refine_at || encoder->in_flight > 0)) return;
  if (!refine && now < last_sent + frame_interval()) return;
  encoder_send(encoder, nv12, want_key);
  if (!encoder_write(encoder)) return encoder_gone(encoder);
  in_flight[flight_in++ % 4] = (struct flight){.time = (uint32_t)(captured / 1000), .captured = captured, .sent = now, .refine = refine};
  credits--;
  last_sent = now;
  if (refine) refine_left--;
  else if (want_key) refine_left = REFINE_FRAMES;
  refine_at = now + (refine ? REFINE_EVERY : 80 * MS);
  want_key = fresh_picture = false;
}

// ---- the pointer's place and picture -------------------------------------------------------

static struct ext_image_capture_source_v1 *cursor_source;
static struct ext_image_copy_capture_cursor_session_v1 *cursor_place;
static struct ext_image_copy_capture_session_v1 *cursor_pictures;
static struct ext_image_copy_capture_frame_v1 *cursor_frame;
static struct wl_pointer *cursor_pointer;

static struct {
  int x, y, hot_x, hot_y, transform;
  bool inside, moved, sent_visible, sent_any;
  int sent_x, sent_y;
  char image[24], sent_image[24];
  // The picture being captured.
  uint32_t format;
  int width, height;
  struct wl_buffer *wl;
  uint8_t *data;
  size_t size;
  uint64_t quiet_until;
} cursor;

static void drop_cursor_buffer(void) {
  if (cursor.wl) wl_buffer_destroy(cursor.wl);
  if (cursor.data) munmap(cursor.data, cursor.size);
  cursor.wl = NULL;
  cursor.data = NULL;
}

static double output_factor(void) {
  int width, height;
  logical_size(current, &width, &height);
  return (double)(current->transform & 1 ? current->height : current->width) / width;
}

// The picture is turned like the display's, the hotspot isn't (both compositors agree).
static void send_cursor_image(void) {
  bool sideways = cursor.transform & 1;
  int width = sideways ? cursor.height : cursor.width, height = sideways ? cursor.width : cursor.height;
  uint8_t *rgba = must(malloc((size_t)width * height * 4)), *out = rgba;
  uint64_t hash = 14695981039346656037ull;
  bool red_first = cursor.format == WL_SHM_FORMAT_ABGR8888;
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++, out += 4) {
      int from_x, from_y;
      turned(cursor.transform, cursor.width, cursor.height, x, y, &from_x, &from_y);
      const uint8_t *in = cursor.data + ((size_t)from_y * cursor.width + from_x) * 4;
      uint32_t alpha = in[3];
      // Wayland's colours are premultiplied, PNG's aren't.
      for (int c = 0; c < 3; c++) {
        uint32_t value = in[red_first ? c : 2 - c];
        out[c] = alpha ? (uint8_t)(value >= alpha ? 255 : value * 255 / alpha) : 0;
      }
      out[3] = (uint8_t)alpha;
      for (int c = 0; c < 4; c++) hash = (hash ^ out[c]) * 1099511628211ull;
    }
  }
  hash ^= (uint64_t)(cursor.hot_x * 4099 + cursor.hot_y);
  char id[24];
  snprintf(id, sizeof id, "%016llx", (unsigned long long)hash);
  if (strcmp(id, cursor.image) != 0) {
    memcpy(cursor.image, id, sizeof id);
    // The viewer keeps the ones it was sent; an animated cursor repeats them.
    static uint64_t known[64];
    static unsigned known_count;
    bool seen = false;
    for (unsigned i = 0; i < known_count && i < 64; i++) seen = seen || known[i] == hash;
    if (!seen) {
      known[known_count++ % 64] = hash;
      char *png = png_base64(rgba, width, height);
      double factor = output_factor();
      struct buffer b = {0};
      print(&b, "{\"t\":\"cursor-image\",\"id\":\"%s\",\"width\":%.4g,\"height\":%.4g,\"hotX\":%.4g,\"hotY\":%.4g,\"png\":\"", id, width / factor, height / factor,
            cursor.hot_x / factor, cursor.hot_y / factor);
      append(&b, png, strlen(png));
      print(&b, "\"}");
      message(&b);
      free(png);
    }
    cursor.moved = true;
  }
  free(rgba);
}

static void next_cursor_picture(void);

static void cursor_transform(void *data, struct ext_image_copy_capture_frame_v1 *frame, uint32_t transform) { cursor.transform = (int)transform & 7; }
static void cursor_damage(void *data, struct ext_image_copy_capture_frame_v1 *frame, int32_t x, int32_t y, int32_t w, int32_t h) {}
static void cursor_time(void *data, struct ext_image_copy_capture_frame_v1 *frame, uint32_t hi, uint32_t lo, uint32_t nsec) {}

static void cursor_ready(void *data, struct ext_image_copy_capture_frame_v1 *frame) {
  ext_image_copy_capture_frame_v1_destroy(frame);
  cursor_frame = NULL;
  if (current && cursor.data) send_cursor_image();
  next_cursor_picture();
}

static void cursor_failed(void *data, struct ext_image_copy_capture_frame_v1 *frame, uint32_t reason) {
  ext_image_copy_capture_frame_v1_destroy(frame);
  cursor_frame = NULL;
  // New constraints bring a new `done`, which tries again.
}

static const struct ext_image_copy_capture_frame_v1_listener cursor_frame_listener = {
    .transform = cursor_transform, .damage = cursor_damage, .presentation_time = cursor_time, .ready = cursor_ready, .failed = cursor_failed};

static void next_cursor_picture(void) {
  if (cursor_frame || !cursor_pictures || !cursor.wl) return;
  cursor_frame = ext_image_copy_capture_session_v1_create_frame(cursor_pictures);
  ext_image_copy_capture_frame_v1_add_listener(cursor_frame, &cursor_frame_listener, NULL);
  ext_image_copy_capture_frame_v1_attach_buffer(cursor_frame, cursor.wl);
  ext_image_copy_capture_frame_v1_damage_buffer(cursor_frame, 0, 0, cursor.width, cursor.height);
  ext_image_copy_capture_frame_v1_capture(cursor_frame);
}

static void cursor_size(void *data, struct ext_image_copy_capture_session_v1 *session, uint32_t width, uint32_t height) {
  cursor.width = (int)width;
  cursor.height = (int)height;
}

static void cursor_format(void *data, struct ext_image_copy_capture_session_v1 *session, uint32_t format) {
  if (format == WL_SHM_FORMAT_ARGB8888 || (format == WL_SHM_FORMAT_ABGR8888 && cursor.format != WL_SHM_FORMAT_ARGB8888)) cursor.format = format;
}

static void cursor_device(void *data, struct ext_image_copy_capture_session_v1 *session, struct wl_array *device) {}
static void cursor_dmabuf(void *data, struct ext_image_copy_capture_session_v1 *session, uint32_t format, struct wl_array *modifiers) {}

static void cursor_constraints(void *data, struct ext_image_copy_capture_session_v1 *session) {
  if (cursor_frame) ext_image_copy_capture_frame_v1_destroy(cursor_frame);
  cursor_frame = NULL;
  drop_cursor_buffer();
  if ((cursor.format != WL_SHM_FORMAT_ARGB8888 && cursor.format != WL_SHM_FORMAT_ABGR8888) || cursor.width < 1 || cursor.height < 1 || cursor.width > 512 ||
      cursor.height > 512)
    return;
  cursor.size = (size_t)cursor.width * cursor.height * 4;
  cursor.wl = shm_buffer(cursor.width, cursor.height, cursor.width * 4, cursor.format, &cursor.data);
  next_cursor_picture();
}

static void drop_cursor(void) {
  if (cursor_frame) ext_image_copy_capture_frame_v1_destroy(cursor_frame);
  if (cursor_pictures) ext_image_copy_capture_session_v1_destroy(cursor_pictures);
  if (cursor_place) ext_image_copy_capture_cursor_session_v1_destroy(cursor_place);
  if (cursor_source) ext_image_capture_source_v1_destroy(cursor_source);
  cursor_frame = NULL;
  cursor_pictures = NULL;
  cursor_place = NULL;
  cursor_source = NULL;
  drop_cursor_buffer();
  cursor.format = 0;
  cursor.inside = false;
}

static void cursor_stopped(void *data, struct ext_image_copy_capture_session_v1 *session) { drop_cursor(); }

static const struct ext_image_copy_capture_session_v1_listener cursor_session_listener = {
    .buffer_size = cursor_size, .shm_format = cursor_format, .dmabuf_device = cursor_device, .dmabuf_format = cursor_dmabuf, .done = cursor_constraints, .stopped = cursor_stopped};

static void cursor_enter(void *data, struct ext_image_copy_capture_cursor_session_v1 *session) { cursor.inside = cursor.moved = true; }

static void cursor_leave(void *data, struct ext_image_copy_capture_cursor_session_v1 *session) {
  cursor.inside = false;
  cursor.moved = true;
}

static void cursor_position(void *data, struct ext_image_copy_capture_cursor_session_v1 *session, int32_t x, int32_t y) {
  cursor.moved = cursor.moved || x != cursor.x || y != cursor.y;
  cursor.x = x;
  cursor.y = y;
}

static void cursor_hotspot(void *data, struct ext_image_copy_capture_cursor_session_v1 *session, int32_t x, int32_t y) {
  cursor.hot_x = x;
  cursor.hot_y = y;
}

static const struct ext_image_copy_capture_cursor_session_v1_listener cursor_place_listener = {
    .enter = cursor_enter, .leave = cursor_leave, .position = cursor_position, .hotspot = cursor_hotspot};

static bool cursor_supported(void) { return capture_sources && copy_captures && seat && pointers; }

static void watch_cursor(void) {
  drop_cursor();
  if (!current || !cursor_supported() || pointer_in_picture) return;
  // The seat has a pointer as soon as we have made one.
  if (!cursor_pointer) cursor_pointer = wl_seat_get_pointer(seat);
  cursor_source = ext_output_image_capture_source_manager_v1_create_source(capture_sources, current->wl);
  cursor_place = ext_image_copy_capture_manager_v1_create_pointer_cursor_session(copy_captures, cursor_source, cursor_pointer);
  ext_image_copy_capture_cursor_session_v1_add_listener(cursor_place, &cursor_place_listener, NULL);
  cursor_pictures = ext_image_copy_capture_cursor_session_v1_get_capture_session(cursor_place);
  ext_image_copy_capture_session_v1_add_listener(cursor_pictures, &cursor_session_listener, NULL);
}

// ---- whether the pointer can be told from the picture ------------------------------------------

struct sample {
  struct zwlr_screencopy_frame_v1 *frame;
  struct wl_buffer *wl;
  uint8_t *data;
  size_t size;
  bool ready, over;
};

static void sample_buffer(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t format, uint32_t width, uint32_t height, uint32_t stride) {
  struct sample *s = data;
  if (s->wl) return;
  s->size = (size_t)stride * height;
  s->wl = shm_buffer((int)width, (int)height, (int)stride, format, &s->data);
}

static void sample_buffer_done(void *data, struct zwlr_screencopy_frame_v1 *frame) {
  struct sample *s = data;
  if (s->wl) zwlr_screencopy_frame_v1_copy(frame, s->wl);
  else s->over = true;
}

static void sample_ready(void *data, struct zwlr_screencopy_frame_v1 *frame, uint32_t hi, uint32_t lo, uint32_t nsec) {
  ((struct sample *)data)->ready = ((struct sample *)data)->over = true;
}

static void sample_failed(void *data, struct zwlr_screencopy_frame_v1 *frame) { ((struct sample *)data)->over = true; }

static const struct zwlr_screencopy_frame_v1_listener sample_listener = {
    .buffer = sample_buffer, .flags = frame_flags_ignored, .ready = sample_ready, .failed = sample_failed,
    .damage = frame_damage, .linux_dmabuf = frame_dmabuf, .buffer_done = sample_buffer_done};

static void turn(struct pollfd *more, int count, uint64_t deadline);

// Asks for the place around the pointer with and without it, in one go, so
// both show the same moment. If they are alike it is drawn in either way.
static void look_at_pointer(void) {
  if (!cursor_supported()) {
    pointer_in_picture = true;
    return;
  }
  // Stays when the display is off or the pointer on another one. Hyprland says
  // whether it draws the pointer itself (0 no, 1 yes, 2 on NVIDIA only), and
  // does so when it runs in a window. Otherwise it counts as part of the
  // picture, which is always safe: it is asked for, then, and never there twice.
  char reply[512], *set;
  bool guess = true;
  if (!nested && ask_hyprland("j/getoption cursor:no_hardware_cursors", reply, sizeof reply)) {
    long drawn = (set = strstr(reply, "\"int\":")) ? strtol(set + 6, NULL, 10) : 2;
    guess = drawn == 1 || (drawn == 2 && access("/dev/nvidiactl", F_OK) == 0);
  }
  uint64_t until = now_us() + 250 * MS;
  wl_display_roundtrip(display);
  if (cursor.inside && !asleep()) {
    double factor = output_factor();
    int width, height, x = (int)(cursor.x / factor) - 32, y = (int)(cursor.y / factor) - 32;
    logical_size(current, &width, &height);
    if (x > width - 64) x = width - 64;
    if (y > height - 64) y = height - 64;
    struct sample samples[2] = {{0}};
    for (int i = 0; i < 2; i++) {
      samples[i].frame = zwlr_screencopy_manager_v1_capture_output_region(screencopy, i, current->wl, x < 0 ? 0 : x, y < 0 ? 0 : y, 64, 64);
      zwlr_screencopy_frame_v1_add_listener(samples[i].frame, &sample_listener, &samples[i]);
    }
    while (!(samples[0].over && samples[1].over) && now_us() < until && !wl_display_get_error(display)) turn(NULL, 0, until);
    if (samples[0].ready && samples[1].ready && samples[0].size == samples[1].size)
      guess = memcmp(samples[0].data, samples[1].data, samples[0].size) == 0;
    for (int i = 0; i < 2; i++) {
      zwlr_screencopy_frame_v1_destroy(samples[i].frame);
      if (samples[i].wl) wl_buffer_destroy(samples[i].wl);
      if (samples[i].data) munmap(samples[i].data, samples[i].size);
    }
  }
  pointer_in_picture = guess;
  if (guess) drop_cursor();
}

// The viewer draws the pointer where it put it, at once; what the compositor
// says about that a little later would only pull it back. So this speaks up
// when the viewer has been still for a moment, or the pointer changes shape.
static void send_cursor(uint64_t now) {
  if (!cursor.moved || !current || !cursor_place) return;
  bool sideways = current->transform & 1, new_image = strcmp(cursor.image, cursor.sent_image) != 0;
  if (now < cursor.quiet_until && !new_image) return;
  cursor.moved = false;
  bool near = abs(cursor.x - cursor.sent_x) <= 1 && abs(cursor.y - cursor.sent_y) <= 1;
  if (cursor.sent_any && near && cursor.sent_visible == cursor.inside && !new_image) return;
  struct buffer b = {0};
  print(&b, "{\"t\":\"cursor\",\"x\":%.5f,\"y\":%.5f,\"visible\":%s", (double)cursor.x / (sideways ? current->height : current->width),
        (double)cursor.y / (sideways ? current->width : current->height), cursor.inside ? "true" : "false");
  if (cursor.image[0]) print(&b, ",\"image\":\"%s\"", cursor.image);
  print(&b, "}");
  message(&b);
  cursor.sent_any = true;
  cursor.sent_visible = cursor.inside;
  cursor.sent_x = cursor.x;
  cursor.sent_y = cursor.y;
  memcpy(cursor.sent_image, cursor.image, sizeof cursor.image);
  if (cursor.quiet_until < now + 16 * MS) cursor.quiet_until = now + 16 * MS;
}

// ---- input ---------------------------------------------------------------------------------

static struct zwlr_virtual_pointer_v1 *pointer;
// `keys` is a plain US keyboard; `letters` has whatever else is being typed on it.
static struct zwp_virtual_keyboard_v1 *keys, *letters;
static uint32_t letters_now[64];
static size_t letters_count;

static uint32_t held_buttons[3] = {BTN_LEFT, BTN_RIGHT, BTN_MIDDLE};
static bool caps;
static uint64_t scroll_end = NEVER;
static bool scrolling_x, scrolling_y;

static void set_keymap(struct zwp_virtual_keyboard_v1 *keyboard, const char *map) {
  size_t size = strlen(map) + 1;
  int fd = memfd_create("klein-keymap", MFD_CLOEXEC);
  if (fd < 0 || write(fd, map, size) != (ssize_t)size) out_of_memory();
  zwp_virtual_keyboard_v1_keymap(keyboard, WL_KEYBOARD_KEYMAP_FORMAT_XKB_V1, fd, (uint32_t)size);
  close(fd);
}

static void set_letters(const uint32_t *characters, size_t count) {
  char *map = keymap_for(characters, count);
  set_keymap(letters, map);
  // It says what is about to be typed.
  forget(map, strlen(map));
  memcpy(letters_now, characters, count * sizeof *characters);
  letters_count = count;
}

static void open_pointer(void) {
  if (pointer) zwlr_virtual_pointer_v1_destroy(pointer);
  pointer = NULL;
  if (!pointers) return;
  // Bound to the output being watched, so positions are fractions of it.
  if (current) pointer = zwlr_virtual_pointer_manager_v1_create_virtual_pointer_with_output(pointers, seat, current->wl);
}

static void open_keyboards(void) {
  if (!keyboards || !seat || keys) return;
  keys = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(keyboards, seat);
  set_keymap(keys, us_keymap);
  letters = zwp_virtual_keyboard_manager_v1_create_virtual_keyboard(keyboards, seat);
  // Most of what people type beyond ASCII, so that a new keymap is rare.
  static const uint32_t usual[] = {0xe4, 0xf6, 0xfc, 0xc4, 0xd6, 0xdc, 0xdf, 0xe9, 0xe8, 0xe0, 0xe7, 0xea, 0xe2, 0xee, 0xf4, 0xfb, 0xf1, 0xe1, 0xed, 0xf3, 0xfa,
                                   0xe5, 0xe6, 0xf8, 0xc9, 0xc5, 0xc6, 0xd8, 0x20ac, 0xa3, 0xa7, 0xb0, 0xb4, 0xab, 0xbb, 0x2018, 0x2019, 0x201c, 0x201d, 0x201e, 0x2013, 0x2014, 0x2026};
  set_letters(usual, sizeof usual / sizeof *usual);
}

static uint32_t held_modifiers(void) {
  uint32_t mask = 0;
  for (uint32_t key = 0; key < 256; key++)
    if (shared->held[key]) mask |= key_modifier(key);
  return mask;
}

static void send_modifiers(uint32_t mask, bool with_caps) { zwp_virtual_keyboard_v1_modifiers(keys, mask, 0, with_caps ? MOD_CAPS : 0, 0); }

static void press(struct zwp_virtual_keyboard_v1 *keyboard, uint32_t key, bool down) {
  zwp_virtual_keyboard_v1_key(keyboard, now_ms(), key, down ? WL_KEYBOARD_KEY_STATE_PRESSED : WL_KEYBOARD_KEY_STATE_RELEASED);
}

static void set_key(uint32_t key, bool down) {
  if (!keys || key >= 256 || shared->held[key] == down) return;
  shared->held[key] = down;
  press(keys, key, down);
  if (key == KEY_CAPSLOCK && down) caps = !caps;
  if (key_modifier(key) || key == KEY_CAPSLOCK) send_modifiers(held_modifiers(), caps);
}

static void pointer_frame(void) { zwlr_virtual_pointer_v1_frame(pointer); }

static void move_to(double x, double y) {
  if (!pointer || !current) return;
  const int extent = 1 << 20;
  int at_x, at_y;
  // wlroots takes positions as the display's hardware would, Hyprland as people see them.
  turned(lock_notifier ? 0 : current->transform, extent + 1, extent + 1, (int)(x * extent), (int)(y * extent), &at_x, &at_y);
  zwlr_virtual_pointer_v1_motion_absolute(pointer, now_ms(), (uint32_t)at_x, (uint32_t)at_y, (uint32_t)extent, (uint32_t)extent);
  pointer_frame();
  bool sideways = current->transform & 1;
  cursor.sent_x = (int)(x * (sideways ? current->height : current->width));
  cursor.sent_y = (int)(y * (sideways ? current->width : current->height));
  cursor.sent_any = cursor.sent_visible = true;
  cursor.quiet_until = now_us() + 250 * MS;
}

static void set_button(int which, bool down) {
  if (!pointer || shared->buttons[which] == down) return;
  shared->buttons[which] = down;
  zwlr_virtual_pointer_v1_button(pointer, now_ms(), held_buttons[which], down ? WL_POINTER_BUTTON_STATE_PRESSED : WL_POINTER_BUTTON_STATE_RELEASED);
  pointer_frame();
}

// The source goes after each axis: both Hyprland and wlroots keep it with the axis named last.
static void stop_axis(uint32_t axis) {
  zwlr_virtual_pointer_v1_axis_stop(pointer, now_ms(), axis);
  zwlr_virtual_pointer_v1_axis_source(pointer, WL_POINTER_AXIS_SOURCE_FINGER);
}

static void move_axis(uint32_t axis, double by) {
  zwlr_virtual_pointer_v1_axis(pointer, now_ms(), axis, wl_fixed_from_double(by));
  zwlr_virtual_pointer_v1_axis_source(pointer, WL_POINTER_AXIS_SOURCE_FINGER);
}

static void stop_scrolling(void) {
  scroll_end = NEVER;
  if (!pointer || (!scrolling_x && !scrolling_y)) return;
  if (scrolling_x) stop_axis(WL_POINTER_AXIS_HORIZONTAL_SCROLL);
  if (scrolling_y) stop_axis(WL_POINTER_AXIS_VERTICAL_SCROLL);
  pointer_frame();
  scrolling_x = scrolling_y = false;
}

static void scroll(double dx, double dy, const char *phase) {
  if (!pointer) return;
  dx /= finger_factor();
  dy /= finger_factor();
  if (dx != 0 || dy != 0) {
    if (dx != 0) move_axis(WL_POINTER_AXIS_HORIZONTAL_SCROLL, dx);
    if (dy != 0) move_axis(WL_POINTER_AXIS_VERTICAL_SCROLL, dy);
    pointer_frame();
    scrolling_x = scrolling_x || dx != 0;
    scrolling_y = scrolling_y || dy != 0;
  }
  // Told that the finger lifted, programs glide on by themselves. The viewer
  // sends its own glide, so they only hear of it once that is over, or didn't come.
  scroll_end = now_us() + (strcmp(phase, "momentum-end") == 0 ? 0 : strcmp(phase, "end") == 0 ? 80 * MS : 200 * MS);
}

static void release_all(void) {
  if (keys)
    for (uint32_t key = 0; key < 256; key++)
      if (shared->held[key]) set_key(key, false);
  if (keys && caps) {
    caps = false;
    send_modifiers(0, false);
  }
  for (int i = 0; i < 3; i++) set_button(i, false);
  stop_scrolling();
}

// ---- typing text ------------------------------------------------------------------------------

#define PER_TICK 4

static struct {
  bool active, enter, failed, quiet;
  bool waiting;  // for the compositor to have taken the last ones
  uint32_t id;
  char *text, *at;
  size_t size;
  uint32_t modifiers;
  uint64_t next;
} typing;

static void typing_taken(void *data, struct wl_callback *callback, uint32_t serial) {
  wl_callback_destroy(callback);
  typing.waiting = false;
}

static const struct wl_callback_listener typing_listener = {.done = typing_taken};

static uint32_t next_character(char **at) {
  const uint8_t *in = (const uint8_t *)*at;
  int more = in[0] >= 0xf0 ? 3 : in[0] >= 0xe0 ? 2 : in[0] >= 0xc0 ? 1 : 0;
  uint32_t c = more == 0 ? in[0] : in[0] & (0x3f >> more);
  int taken = 1;
  for (; taken <= more && (in[taken] & 0xc0) == 0x80; taken++) c = c << 6 | (in[taken] & 0x3f);
  *at += taken;
  return taken == more + 1 && (more == 0 ? c < 0x80 : true) ? c : 0xfffd;
}

static int letter_index(uint32_t c) {
  for (size_t i = 0; i < letters_count; i++)
    if (letters_now[i] == c) return (int)i;
  return -1;
}

// Makes a keymap of what is coming up.
static void prepare_letters(char *at) {
  uint32_t next[64];
  size_t count = 0;
  while (*at && count < spare_key_count) {
    uint32_t c = next_character(&at);
    bool known = c < 0x80;
    for (size_t i = 0; i < count; i++) known = known || next[i] == c;
    if (!known) next[count++] = c;
  }
  set_letters(next, count);
  explicit_bzero(next, sizeof next);
}

static void start_typing(uint32_t id, const char *text, bool enter) {
  typing.active = true;
  typing.quiet = false;
  typing.enter = enter;
  typing.failed = !keys;
  typing.waiting = false;
  typing.id = id;
  typing.size = strlen(text) + 1;
  typing.text = typing.at = must(strdup(text));
  typing.next = 0;
  typing.modifiers = keys ? held_modifiers() : 0;
  // It is typed as it is, whatever is held down or locked.
  if (keys && (typing.modifiers || caps)) send_modifiers(0, false);
}

static void type_character(uint32_t c) {
  if (c < 0x80) {
    bool shift;
    uint32_t key = key_of_ascii(c, &shift);
    if (!key) return;
    if (shift) {
      press(keys, KEY_LEFTSHIFT, true);
      send_modifiers(MOD_SHIFT, false);
    }
    // A key that is held down can't be pressed again.
    if (key < 256 && shared->held[key]) set_key(key, false);
    press(keys, key, true);
    press(keys, key, false);
    if (shift) {
      press(keys, KEY_LEFTSHIFT, false);
      send_modifiers(0, false);
    }
    return;
  }
  int index = letter_index(c);
  if (index < 0) return;
  press(letters, spare_keys[index], true);
  press(letters, spare_keys[index], false);
}

static void end_typing(void) {
  forget(typing.text, typing.size);
  typing.text = typing.at = NULL;
  typing.active = false;
  if (keys && (held_modifiers() || caps)) send_modifiers(held_modifiers(), caps);
}

static void typed_enough(void) {
  wl_callback_add_listener(wl_display_sync(display), &typing_listener, NULL);
  typing.waiting = true;
}

// Types a few characters; the rest wait until the compositor has had them, so
// a busy one is never handed a key press without its release.
static bool type_some(uint64_t now) {
  if (typing.waiting || now < typing.next) return false;
  if (typing.failed || (!*typing.at && !typing.enter)) {
    end_typing();
    return true;
  }
  for (int i = 0; i < PER_TICK && *typing.at; i++) {
    char *at = typing.at;
    uint32_t c = next_character(&at);
    if (c >= 0x80 && letter_index(c) < 0) {
      if (i > 0) break;
      prepare_letters(typing.at);
      typed_enough();
      // Programs compile the new keymap when they get it.
      typing.next = now + 25 * MS;
      return false;
    }
    type_character(c);
    typing.at = at;
  }
  if (!*typing.at && typing.enter) {
    typing.enter = false;
    typed_at_lock();
    press(keys, KEY_ENTER, true);
    press(keys, KEY_ENTER, false);
  }
  typed_enough();
  typing.next = now + 3 * MS;
  return false;
}

static void answer(const char *what, uint32_t id, const char *problem) {
  struct buffer b = {0};
  print(&b, "{\"t\":\"%s\",\"id\":%u,\"ok\":%s", what, id, problem ? "false" : "true");
  if (problem) {
    print(&b, ",\"message\":");
    print_string(&b, problem);
  }
  print(&b, "}");
  message(&b);
}

// ---- display power and the lock screen ------------------------------------------------------------

static bool wake(void) {
  if (nested) return false;
  bool any = false;
  for (struct output *o = outputs; o; o = o->next) {
    if (!o->power || !o->off) continue;
    zwlr_output_power_v1_set_mode(o->power, ZWLR_OUTPUT_POWER_V1_MODE_ON);
    any = true;
  }
  return any;
}

static bool installed(const char *program) {
  const char *path = getenv("PATH");
  char dirs[8192], file[4400];
  snprintf(dirs, sizeof dirs, "%s:/usr/bin:/usr/local/bin:/run/current-system/sw/bin", path ? path : "");
  for (char *save, *dir = strtok_r(dirs, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
    snprintf(file, sizeof file, "%s/%s", dir, program);
    if (access(file, X_OK) == 0) return true;
  }
  return false;
}

static void run_shell(const char *command) {
  posix_spawnattr_t attributes;
  posix_spawn_file_actions_t files;
  posix_spawnattr_init(&attributes);
  posix_spawn_file_actions_init(&files);
  sigset_t none, usual;
  sigemptyset(&none);
  sigemptyset(&usual);
  sigaddset(&usual, SIGPIPE);
  posix_spawnattr_setsigmask(&attributes, &none);
  posix_spawnattr_setsigdefault(&attributes, &usual);
  // Out of our session: a lock screen has to outlive us.
  posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSID);
  for (int fd = 0; fd < 3; fd++) posix_spawn_file_actions_addopen(&files, fd, "/dev/null", O_RDWR, 0);
  char *argv[] = {"sh", "-c", (char *)command, NULL};
  pid_t pid;
  if (posix_spawn(&pid, "/bin/sh", &files, &attributes, argv, environ) != 0) note("could not run the lock command");
  posix_spawnattr_destroy(&attributes);
  posix_spawn_file_actions_destroy(&files);
}

// The ways to lock this desktop, best first; each is given a while to work. A
// lock screen can crash as it starts, so an only way is tried twice.
static const char *lock_command(int attempt) {
  const char *commands[5];
  int count = 0;
  const char *own = getenv("KLEIN_SCREEN_LOCK");
  if (own && *own) return attempt < 2 ? own : NULL;
  // Omarchy's own, which also locks 1Password. It needs OMARCHY_PATH, which only its session has.
  if (installed("omarchy-system-lock")) commands[count++] = "export OMARCHY_PATH=\"${OMARCHY_PATH:-/usr/share/omarchy}\"; exec omarchy-system-lock";
  // hypridle, swayidle and desktops listen for this, and start the locker they are set up with.
  if (installed("loginctl"))
    commands[count++] = "exec loginctl lock-session \"${XDG_SESSION_ID:-$(loginctl show-user \"$(id -u)\" --property=Display --value)}\"";
  if (installed("hyprlock")) commands[count++] = "exec hyprlock";
  if (installed("swaylock")) commands[count++] = "exec swaylock";
  if (count == 1 && attempt == 1) return commands[0];
  return attempt < count ? commands[attempt] : NULL;
}

static struct {
  bool active;
  int attempt;
  uint64_t next;
} locking;

static void lock_step(uint64_t now) {
  if (!locking.active || now < locking.next) return;
  const char *command = locked ? NULL : lock_command(locking.attempt++);
  if (!command) {
    if (!locked && lock_known) note("the screen could not be locked");
    locking.active = false;
    return;
  }
  run_shell(command);
  // Without a way to tell whether it worked, the first way has to do. A busy
  // computer starts its lock screen slowly, so the last one gets longest.
  locking.next = now + (lock_command(locking.attempt) ? 2500 : 5000) * MS;
  if (!lock_known) locking.active = false;
}

static void start_locking(void) {
  if (nested || locked || locking.active) return;
  locking.active = true;
  locking.attempt = 0;
  locking.next = 0;
}

static struct {
  enum { NOT_UNLOCKING, WAKING, CLEARING, TYPING, CHECKING } stage;
  uint32_t id;
  char *password;
  size_t size;
  uint64_t until;
} unlocking;

static void end_unlocking(const char *problem) {
  forget(unlocking.password, unlocking.size);
  unlocking.password = NULL;
  unlocking.stage = NOT_UNLOCKING;
  answer("unlocked", unlocking.id, problem);
}

static void start_unlocking(uint32_t id, const char *password) {
  // Never typed anywhere but at a lock screen.
  if (nested || !lock_known) return answer("unlocked", id, nested ? "This desktop has no lock screen." : "Klein can't see the lock screen on this desktop. Type the password there instead.");
  if (!keys) return answer("unlocked", id, "Klein can't type on this desktop.");
  if (!locked) {
    wake();
    return answer("unlocked", id, NULL);
  }
  bool was_asleep = wake();
  typed_at_lock();
  unlocking.id = id;
  unlocking.password = must(strdup(password));
  unlocking.size = strlen(password) + 1;
  unlocking.stage = WAKING;
  // A display that comes on can keep the compositor busy for a moment.
  unlocking.until = now_us() + (was_asleep ? 700 : 30) * MS;
}

static bool displays_off(void) {
  for (struct output *o = outputs; o; o = o->next)
    if (o->off) return true;
  return false;
}

static void unlock_step(uint64_t now) {
  if (unlocking.stage == NOT_UNLOCKING) return;
  if (unlocking.stage != CHECKING && !locked) {
    // Someone else was faster. The rest of the password belongs nowhere now.
    if (typing.active) end_typing();
    return end_unlocking(NULL);
  }
  switch (unlocking.stage) {
    case WAKING:
      if (now < unlocking.until || (displays_off() && now < unlocking.until + 4000 * MS)) return;
      // Whatever was left in the field.
      press(keys, KEY_ESC, true);
      press(keys, KEY_ESC, false);
      unlocking.stage = CLEARING;
      unlocking.until = now + 60 * MS;
      return;
    case CLEARING:
      if (now < unlocking.until) return;
      start_typing(0, unlocking.password, true);
      typing.quiet = true;
      unlocking.stage = TYPING;
      return;
    case TYPING:
      if (typing.active) return;
      unlocking.stage = CHECKING;
      unlocking.until = now + CHECKING_FOR;
      return;
    default:
      if (!locked) end_unlocking(NULL);
      else if (now >= unlocking.until) end_unlocking("Still locked. Check the password and try again.");
  }
}

// Without Hyprland's notifier: what logind was told, which not every locker does.
static bool logind_locked(void) {
  FILE *out = popen("loginctl show-session \"${XDG_SESSION_ID:-$(loginctl show-user \"$(id -u)\" --property=Display --value)}\" --property=LockedHint --value 2>/dev/null", "re");
  char line[16] = "";
  if (!out) return false;
  if (!fgets(line, sizeof line, out)) line[0] = '\0';
  pclose(out);
  return strncmp(line, "yes", 3) == 0;
}

// ---- displays -------------------------------------------------------------------------------------

static void choose_output(struct output *o) {
  if (o == current) return;
  release_all();
  drop_shot(&live);
  drop_shot(&check);
  drop_buffers();
  drop_cursor();
  current = o;
  cursor.sent_any = false;
  out_width = out_height = 0;
  fresh_picture = false;
  want_key = true;
  retry_capture = waiting_since = 0;
  refine_left = 0;
  if (!o) return;
  if (!view_only) open_pointer();
  watch_cursor();
}

static void output_gone(struct output *o) {
  if (o == current) choose_output(NULL);
}

static void send_displays(void) {
  if (!current) choose_output(primary_output());
  struct buffer b = {0};
  print(&b, "{\"t\":\"displays\",");
  print_displays(&b);
  print(&b, ",\"display\":");
  print_string(&b, current ? current->name : "");
  print(&b, "}");
  message(&b);
  if (!current) say_stalled("No display is connected.");
}

static void send_state(void) {
  static int before = -1;
  bool sleeping = asleep(), is_locked = locked && !nested;
  int now = is_locked | sleeping << 1;
  if (now == before) return;
  before = now;
  struct buffer b = {0};
  print(&b, "{\"t\":\"state\",\"locked\":%s,\"asleep\":%s}", is_locked ? "true" : "false", sleeping ? "true" : "false");
  message(&b);
}

static void send_status(const char *unavailable, const char *why) {
  struct buffer b = {0};
  print(&b, "{\"t\":\"status\",\"platform\":\"linux\",\"available\":%s", unavailable ? "false" : "true");
  if (unavailable) {
    print(&b, ",\"unavailable\":\"%s\",\"message\":", unavailable);
    print_string(&b, why);
  }
  print(&b, ",\"locked\":%s,\"cursor\":%s,", locked && !nested ? "true" : "false", cursor_supported() && !pointer_in_picture ? "true" : "false");
  print_displays(&b);
  if (current) {
    print(&b, ",\"display\":");
    print_string(&b, current->name);
  }
  print(&b, "}");
  message(&b);
}

// ---- commands ----------------------------------------------------------------------------------------

struct queued {
  struct queued *next;
  char *line;
  size_t size;
};

static struct queued *queue, **queue_end = &queue;

static void on_input(void) {
  typed_at_lock();
  // Like touching the machine itself.
  if (asleep()) wake();
}

// Input, which is done in order: what follows a text waits until it is typed.
static void run_input(const struct command *c, const char *type) {
  if (strcmp(type, "release") == 0) return release_all();
  if (view_only) return;
  if (strcmp(type, "move") == 0) {
    move_to(number_of(c, "x"), number_of(c, "y"));
  } else if (strcmp(type, "button") == 0) {
    const char *name = text_of(c, "button");
    int which = strcmp(name, "right") == 0 ? 1 : strcmp(name, "middle") == 0 ? 2 : 0;
    on_input();
    stop_scrolling();
    move_to(number_of(c, "x"), number_of(c, "y"));
    set_button(which, truth_of(c, "down"));
  } else if (strcmp(type, "scroll") == 0) {
    scroll(number_of(c, "dx"), number_of(c, "dy"), text_of(c, "phase"));
  } else if (strcmp(type, "key") == 0) {
    uint32_t key = key_of_code(text_of(c, "code"));
    on_input();
    if (key) set_key(key, truth_of(c, "down"));
  } else if (strcmp(type, "text") == 0) {
    on_input();
    start_typing((uint32_t)number_of(c, "id"), text_of(c, "text"), truth_of(c, "enter"));
  } else if (strcmp(type, "unlock") == 0) {
    start_unlocking((uint32_t)number_of(c, "id"), text_of(c, "password"));
  } else if (strcmp(type, "wake") == 0) {
    wake();
  } else if (strcmp(type, "lock") == 0) {
    start_locking();
  }
}

static bool stopping;

static const char *why_unavailable(const char **message) {
  if (!screencopy || zwlr_screencopy_manager_v1_get_version(screencopy) < 3 || !shm || !pointers || zwlr_virtual_pointer_manager_v1_get_version(pointers) < 2 || !keyboards || !seat) {
    *message = "Klein can't control this desktop yet. It works with Hyprland and Sway.";
    return "unsupported";
  }
  if (!encoder_available()) {
    *message = "Install ffmpeg on this computer to see its screen from another device.";
    return "unsupported";
  }
  if (!primary_output()) {
    *message = "No display is connected.";
    return "no-screen";
  }
  return NULL;
}

static void start_session(const struct command *c) {
  view_only = truth_of(c, "viewOnly");
  nested = truth_of(c, "nested");
  started = true;
  start_time = now_us();
  if (!lock_notifier && !nested) locked = logind_locked();
  shared->began_locked = locked && !nested;
  // The session this one takes over from found it locked, and left the lock to this one.
  // It may have typed a password that is still being checked.
  if (truth_of(c, "relock") && !nested) {
    shared->began_locked = shared->typed_while_locked = true;
    shared->typed_at = now_us();
  }
  const char *why, *unavailable = why_unavailable(&why), *wish = text_of(c, "display");
  if (unavailable) {
    send_status(unavailable, why);
    say_fatal(why);
    quit(1);
  }
  struct output *first = NULL;
  for (struct output *o = outputs; o; o = o->next)
    if (o->width > 0 && strcmp(o->name, wish) == 0) first = o;
  if (!first) first = focused_output();
  if (!first) first = primary_output();
  if (!view_only) open_keyboards();
  choose_output(first);
  look_at_pointer();
  send_status(NULL, NULL);
  displays_changed = false;
  state_changed = true;
  // Up by the time the first picture is, and the first `view` usually too.
}

static void run_command(char *line, size_t size) {
  struct command c = {.line = line, .size = size};
  // Decoding changes the line, so input that has to wait is copied first.
  char *copy = must(malloc(size + 1));
  memcpy(copy, line, size + 1);
  if (!parse_command(&c)) {
    note("a command could not be read");
    return forget(copy, size + 1);
  }
  const char *type = text_of(&c, "t");
  bool waits = false;
  if (!started && strcmp(type, "start") != 0) note("a command came before start");
  else if (strcmp(type, "start") == 0) {
    if (!started) start_session(&c);
  } else if (strcmp(type, "credit") == 0) {
    credits += (long)number_of(&c, "n");
  } else if (strcmp(type, "bitrate") == 0) {
    double value = number_of(&c, "kbps");
    if (value >= 100 && value <= 200000) kbps = (int)value;
  } else if (strcmp(type, "stop") == 0) {
    stopping = true;
    // The session taking over locks it instead.
    const struct field *relock = field(&c, "relock");
    if (relock && !relock->truth) shared->began_locked = false;
  } else if (strcmp(type, "refresh") == 0) {
    want_key = true;
  } else if (strcmp(type, "view") == 0) {
    int width = (int)number_of(&c, "width"), height = (int)number_of(&c, "height"), fps = (int)number_of(&c, "fps");
    if (width > 0 && height > 0) {
      if (view_width) view_changed = now_us() + 120 * MS;
      view_width = width;
      view_height = height;
    }
    if (fps > 0) view_fps = fps > 60 ? 60 : fps < 5 ? 5 : fps;
  } else if (strcmp(type, "display") == 0) {
    for (struct output *o = outputs; o; o = o->next)
      if (o->width > 0 && strcmp(o->name, text_of(&c, "id")) == 0 && o != current) {
        choose_output(o);
        displays_changed = state_changed = true;
      }
  } else waits = true;
  if (waits) {
    struct queued *q = must(calloc(1, sizeof *q));
    q->line = copy;
    q->size = size + 1;
    *queue_end = q;
    queue_end = &q->next;
  } else forget(copy, size + 1);
}

static void run_queue(void) {
  while (queue && !typing.active && unlocking.stage == NOT_UNLOCKING) {
    struct queued *q = queue;
    queue = q->next;
    if (!queue) queue_end = &queue;
    struct command c = {.line = q->line, .size = q->size};
    if (parse_command(&c)) run_input(&c, text_of(&c, "t"));
    explicit_bzero(&c, sizeof c);
    forget(q->line, q->size);
    free(q);
  }
}

static bool stdin_open = true;

static void read_commands(void) {
  static char *line;
  static size_t size, room;
  if (room - size < 8192) {
    size_t bigger = room ? room * 2 : 16384;
    char *next = must(malloc(bigger));
    if (size) memcpy(next, line, size);
    forget(line, room);
    line = next;
    room = bigger;
  }
  ssize_t n = read(STDIN_FILENO, line + size, room - size - 1);
  if (n == 0 || (n < 0 && errno != EAGAIN && errno != EINTR)) {
    stdin_open = false;
    stopping = true;
    return;
  }
  if (n < 0) return;
  size += (size_t)n;
  size_t from = 0;
  for (size_t i = size - (size_t)n; i < size; i++) {
    if (line[i] != '\n') continue;
    line[i] = '\0';
    if (i > from) run_command(line + from, i - from);
    from = i + 1;
  }
  size_t left = size - from;
  if (left > MAX_LINE) {
    note("a command was too long");
    left = 0;
  }
  memmove(line, line + from, left);
  explicit_bzero(line + left, size - left);
  size = left;
}

// ---- the loop --------------------------------------------------------------------------------------------

static int signals = -1;

static void reap(void) {
  int status;
  pid_t pid;
  while ((pid = waitpid(-1, &status, WNOHANG)) > 0) {}
}

// One turn: waits for the compositor or whatever `more` names, at most until `deadline`.
static void turn(struct pollfd *more, int count, uint64_t deadline) {
  while (wl_display_prepare_read(display) != 0)
    if (wl_display_dispatch_pending(display) < 0) break;
  int flushed = wl_display_flush(display);
  struct pollfd fds[8] = {{.fd = wl_display_get_fd(display), .events = POLLIN | (flushed < 0 && errno == EAGAIN ? POLLOUT : 0)}};
  if (count > 0) memcpy(fds + 1, more, (size_t)count * sizeof *more);
  uint64_t now = now_us();
  int timeout = deadline == NEVER ? -1 : deadline <= now ? 0 : (int)((deadline - now + 999) / 1000);
  if (poll(fds, (nfds_t)count + 1, timeout) < 0) {
    for (int i = 0; i <= count; i++) fds[i].revents = 0;
  }
  if (fds[0].revents & (POLLIN | POLLERR | POLLHUP)) wl_display_read_events(display);
  else wl_display_cancel_read(display);
  if (count > 0) memcpy(more, fds + 1, (size_t)count * sizeof *more);
  wl_display_dispatch_pending(display);
}

// A session that found the screen locked and typed at it leaves it locked. The
// password it typed last may be right and still being checked: that is waited for.
static void lock_again(void) {
  if (!shared->began_locked || !shared->typed_while_locked) return;
  for (uint64_t next_logind = 0;;) {
    uint64_t now = now_us();
    if (!lock_notifier && now >= next_logind) {
      locked = logind_locked();
      next_logind = now + 500 * MS;
    }
    if (!locked || now >= shared->typed_at + ACCEPTING || wl_display_get_error(display)) break;
    turn(NULL, 0, now + 50 * MS);
  }
  if (locked) return;
  start_locking();
  while (locking.active && !wl_display_get_error(display)) {
    lock_step(now_us());
    if (!locked && locking.active) turn(NULL, 0, now_us() + 50 * MS);
  }
}

static void quit(int code) {
  // Whatever happens below must not go on for ever.
  alarm(20);
  if (display && !wl_display_get_error(display)) {
    if (typing.active) end_typing();
    release_all();
    wl_display_roundtrip(display);
  }
  if (unlocking.stage != NOT_UNLOCKING) forget(unlocking.password, unlocking.size);
  encoder_stop(encoder);
  encoder_stop(next_encoder);
  encoder = next_encoder = NULL;
  if (display && !wl_display_get_error(display)) lock_again();
  if (stats.on && stats.frames) {
    note("%llu frames, %llu kB, %llu captures (%llu unchanged); convert %.2f ms, encode %.2f ms, capture to packet %.2f ms (worst %.2f)", (unsigned long long)stats.frames,
         (unsigned long long)stats.bytes / 1000, (unsigned long long)stats.captures, (unsigned long long)stats.unchanged, (double)stats.convert / 1000 / (double)(stats.captures + 1),
         (double)stats.encode / 1000 / (double)stats.frames, (double)stats.total / 1000 / (double)stats.frames, (double)stats.worst / 1000);
  }
  // Give what was said a moment to get out.
  for (int i = 0; i < 20 && sent < sending.size && !stdout_lost; i++) {
    struct pollfd out = {.fd = STDOUT_FILENO, .events = POLLOUT};
    poll(&out, 1, 50);
    flush_records();
  }
  shared->clean = true;
  exit(code);
}

static uint64_t sooner(uint64_t a, uint64_t b) { return a < b ? a : b; }

static void session(void) {
  uint64_t next_logind = lock_notifier ? NEVER : 0;
  while (!stopping && !stdout_lost) {
    uint64_t now = now_us(), deadline = NEVER;
    if (wl_display_get_error(display)) {
      say_fatal("The desktop on this computer ended.");
      quit(2);
    }
    if (started) {
      if (displays_changed) {
        for (struct output *o = outputs; o; o = o->next) output_extras(o);
        displays_changed = false;
        send_displays();
      }
      if (!nested && now >= next_logind) {
        bool was = locked;
        locked = logind_locked();
        state_changed = state_changed || was != locked;
        next_logind = now + 4000 * MS;
      }
      if (state_changed) {
        state_changed = false;
        send_state();
      }
      run_queue();
      if (typing.active && type_some(now)) {
        if (!typing.quiet) answer("typed", typing.id, typing.failed ? "Klein can't type on this desktop." : NULL);
        run_queue();
      }
      unlock_step(now);
      lock_step(now);
      if (now >= scroll_end) stop_scrolling();
      if (unlocking.stage == NOT_UNLOCKING) run_queue();

      pick_size(now);
      convert();
      keep_encoder(now);
      send_picture(now);
      convert();
      capture(now);
      send_cursor(now);
      if (waiting_since && base < 0 && now > waiting_since + 3000 * MS && !asleep()) say_stalled("Waiting for the screen.");

      // When to look again without anything happening.
      if (typing.active && !typing.waiting) deadline = sooner(deadline, typing.next);
      if (unlocking.stage != NOT_UNLOCKING && unlocking.stage != TYPING) deadline = sooner(deadline, now + 20 * MS);
      if (locking.active) deadline = sooner(deadline, now + 50 * MS);
      deadline = sooner(deadline, scroll_end);
      deadline = sooner(deadline, next_logind);
      if (cursor.moved && cursor_place) deadline = sooner(deadline, cursor.quiet_until);
      if (current && !view_width && !out_width) deadline = sooner(deadline, start_time + 300 * MS);
      if (now < view_changed) deadline = sooner(deadline, view_changed);
      if (credits > 0 && current && !asleep()) {
        if (now < retry_capture) deadline = sooner(deadline, retry_capture);
        if (live.frame && live.damage && !check.frame && latest == base) deadline = sooner(deadline, check_at);
        if (waiting_since && base < 0 && !stalled) deadline = sooner(deadline, waiting_since + 3001 * MS);
        if (encoder && encoder->in_flight < MAX_IN_ENCODER && !encoder_writing(encoder)) {
          if (fresh_picture || (want_key && base >= 0)) deadline = sooner(deadline, last_sent + frame_interval());
          else if (refine_left > 0 && encoder->in_flight == 0) deadline = sooner(deadline, refine_at);
        }
      }
      if (next_encoder) deadline = sooner(deadline, next_encoder->started + 2501 * MS);
      if (encoder && encoder->in_flight > 0) deadline = sooner(deadline, encoder->last_in + 2501 * MS);
    }

    struct pollfd fds[7];
    int count = 0, at_stdin = -1, at_stdout = -1, at_signal, encoder_at = -1, next_at = -1;
    fds[at_signal = count++] = (struct pollfd){.fd = signals, .events = POLLIN};
    if (stdin_open) fds[at_stdin = count++] = (struct pollfd){.fd = STDIN_FILENO, .events = POLLIN};
    // Without anything to write this still tells when the reader is gone.
    fds[at_stdout = count++] = (struct pollfd){.fd = STDOUT_FILENO, .events = sent < sending.size ? POLLOUT : 0};
    if (encoder) {
      encoder_at = count;
      fds[count++] = (struct pollfd){.fd = encoder->out, .events = POLLIN};
      if (encoder_writing(encoder)) fds[count++] = (struct pollfd){.fd = encoder->in, .events = POLLOUT};
    }
    if (next_encoder) {
      next_at = count;
      fds[count++] = (struct pollfd){.fd = next_encoder->out, .events = POLLIN};
      if (encoder_writing(next_encoder)) fds[count++] = (struct pollfd){.fd = next_encoder->in, .events = POLLOUT};
    }
    turn(fds, count, deadline);

    if (fds[at_stdout].revents & (POLLERR | POLLHUP)) stdout_lost = true;
    else if (fds[at_stdout].revents & POLLOUT) flush_records();
    if (encoder_at >= 0) {
      struct encoder *e = encoder;
      bool fine = true;
      if (encoder_writing(e)) fine = encoder_write(e);
      if (fine && fds[encoder_at].revents) fine = encoder_read(e, on_packet);
      if (!fine) encoder_gone(e);
    }
    if (next_at >= 0 && next_encoder) {
      struct encoder *e = next_encoder;
      bool fine = true;
      if (encoder_writing(e)) fine = encoder_write(e);
      if (fine && fds[next_at].revents) fine = encoder_read(e, on_packet);
      if (!fine) encoder_gone(e);
    }
    if (at_stdin >= 0 && fds[at_stdin].revents) read_commands();
    if (fds[at_signal].revents) {
      struct signalfd_siginfo info;
      while (read(signals, &info, sizeof info) == sizeof info) {
        if (info.ssi_signo == SIGCHLD) reap();
        else stopping = true;
      }
    }
  }
}

static bool connect_display(void) {
  display = getenv("WAYLAND_DISPLAY") || getenv("WAYLAND_SOCKET") ? wl_display_connect(NULL) : NULL;
  if (!display) return false;
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  for (struct output *o = outputs; o; o = o->next) output_extras(o);
  if (lock_notifier) {
    lock_known = true;
    hyprland_lock_notification_v1_add_listener(hyprland_lock_notifier_v1_get_lock_notification(lock_notifier), &lock_listener, NULL);
  }
  wl_display_roundtrip(display);
  wl_display_roundtrip(display);
  return true;
}

// The parent: waits for the child, and lets go of what it left held.
static int guard(pid_t child) {
  close(STDIN_FILENO);
  close(STDOUT_FILENO);
  int status = 0;
  for (;;) {
    pid_t ended = waitpid(child, &status, WNOHANG);
    if (ended == child || (ended < 0 && errno == ECHILD)) break;
    struct pollfd fd = {.fd = signals, .events = POLLIN};
    poll(&fd, 1, -1);
    struct signalfd_siginfo info;
    while (read(signals, &info, sizeof info) == sizeof info)
      if (info.ssi_signo != SIGCHLD) kill(child, SIGTERM);
  }
  if (shared->clean) return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
  note("the session's process died");
  alarm(22);
  if (!connect_display()) return 4;
  current = primary_output();
  open_keyboards();
  open_pointer();
  if (keys) {
    // A shifted character may have been cut in two.
    shared->held[KEY_LEFTSHIFT] = true;
    for (uint32_t key = 0; key < 256; key++)
      if (shared->held[key]) press(keys, key, false);
    send_modifiers(0, false);
  }
  for (int i = 0; i < 3 && pointer; i++)
    if (shared->buttons[i]) zwlr_virtual_pointer_v1_button(pointer, now_ms(), held_buttons[i], WL_POINTER_BUTTON_STATE_RELEASED);
  if (pointer) {
    // Hyprland lets go of buttons itself, but programs only hear it with the next event.
    zwlr_virtual_pointer_v1_motion(pointer, now_ms(), 0, 0);
    pointer_frame();
  }
  wl_display_roundtrip(display);
  lock_again();
  return 4;
}

int main(int argc, char **argv) {
  bool only_status = argc > 1 && strcmp(argv[1], "--status") == 0;
  stats.on = getenv("KLEIN_SCREEN_STATS") != NULL;
  // Nothing typed ends up in a core file.
  prctl(PR_SET_DUMPABLE, 0);
  signal(SIGPIPE, SIG_IGN);
  sigset_t watched;
  sigemptyset(&watched);
  sigaddset(&watched, SIGTERM);
  sigaddset(&watched, SIGINT);
  sigaddset(&watched, SIGHUP);
  sigaddset(&watched, SIGCHLD);
  sigprocmask(SIG_BLOCK, &watched, NULL);
  // Only pipes: a terminal's flags are shared with the shell.
  struct stat info;
  if (fstat(STDOUT_FILENO, &info) == 0 && (S_ISFIFO(info.st_mode) || S_ISSOCK(info.st_mode))) fcntl(STDOUT_FILENO, F_SETFL, O_NONBLOCK);

  shared = mmap(NULL, sizeof *shared, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (shared == MAP_FAILED) out_of_memory();
  pid_t child = only_status ? 0 : fork();
  // Each its own: a signalfd reports the signals of the process that reads it.
  signals = signalfd(-1, &watched, SFD_NONBLOCK | SFD_CLOEXEC);
  if (child > 0) return guard(child);
  if (!only_status) {
    pid_t parent = getppid();
    prctl(PR_SET_PDEATHSIG, SIGTERM);
    if (getppid() != parent) return 1;
  }

  live.into = check.into = -1;
  if (!connect_display()) {
    const char *x11 = getenv("DISPLAY");
    const char *unavailable = x11 && *x11 && !getenv("WAYLAND_DISPLAY") ? "unsupported" : "no-screen";
    const char *why = unavailable[0] == 'u' ? "Klein can't control X11 desktops. It works with Hyprland and Sway." : "Nobody is signed in to a desktop on this computer.";
    send_status(unavailable, why);
    if (only_status) return 0;
    say_fatal(why);
    quit(1);
  }
  if (only_status) {
    if (!lock_notifier) locked = logind_locked();
    const char *why, *unavailable = why_unavailable(&why);
    send_status(unavailable, why);
    return 0;
  }
  session();
  quit(0);
}

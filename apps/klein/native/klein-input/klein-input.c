// klein-input: the pointer of a Klein Computer agent desktop.
//
// A long-lived zwlr_virtual_pointer_v1 client for one nested Hyprland. It
// connects to $WAYLAND_DISPLAY (always the agent desktop's socket, never the
// user's), prints "ready <width> <height>" and then reads one command per line
// from stdin, answering each with "ok" or "err <reason>" once the compositor
// has processed it:
//
//   move X Y                  absolute, in output-logical pixels
//   down [BUTTON]             BUTTON: left (default) | right | middle | back |
//   up [BUTTON]                       forward | a linux/input-event-codes number
//   click [BUTTON] [COUNT]    COUNT presses at the current position (1-3)
//   scroll DX DY              wheel steps; positive DY scrolls down
//   drag X1 Y1 X2 Y2 [BUTTON] press at 1, glide to 2 in small steps, release
//   extent W H                override the coordinate space (default: output)
//   ping
//
// Replacing a process per action (83 ms each, measured) with this keeps every
// pointer command under a millisecond. Buttons still held when Klein goes away
// (stdin closes, or a reply can no longer be written) are released, so the
// agent desktop's seat is never left with a stuck button.

#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#include <linux/input-event-codes.h>
#include <wayland-client.h>

#include "wlr-virtual-pointer-unstable-v1-client-protocol.h"

#define MAX_HELD 8
#define DRAG_STEPS 12
#define DRAG_STEP_US 8000
#define CLICK_HOLD_US 30000
#define CLICK_GAP_US 60000

static struct wl_display *display;
static struct zwlr_virtual_pointer_manager_v1 *manager;
static uint32_t manager_version;
static struct wl_seat *seat;
static struct wl_output *output;
static struct zwlr_virtual_pointer_v1 *pointer;

static int32_t mode_width, mode_height, output_scale = 1;
static uint32_t extent_width, extent_height;
static uint32_t held[MAX_HELD];
static int held_count;
// Set once stdout is gone (Klein exited mid-command): stop and release.
static bool output_lost;

static void output_geometry(void *data, struct wl_output *o, int32_t x, int32_t y, int32_t pw, int32_t ph,
                            int32_t subpixel, const char *make, const char *model, int32_t transform) {}

static void output_mode(void *data, struct wl_output *o, uint32_t flags, int32_t width, int32_t height,
                        int32_t refresh) {
  if (flags & WL_OUTPUT_MODE_CURRENT) {
    mode_width = width;
    mode_height = height;
  }
}

static void output_done(void *data, struct wl_output *o) {}

static void output_scale_event(void *data, struct wl_output *o, int32_t factor) {
  if (factor > 0) output_scale = factor;
}

static const struct wl_output_listener output_listener = {
    .geometry = output_geometry,
    .mode = output_mode,
    .done = output_done,
    .scale = output_scale_event,
};

static void registry_global(void *data, struct wl_registry *registry, uint32_t name, const char *interface,
                            uint32_t version) {
  if (strcmp(interface, zwlr_virtual_pointer_manager_v1_interface.name) == 0 && !manager) {
    manager_version = version < 2 ? version : 2;
    manager = wl_registry_bind(registry, name, &zwlr_virtual_pointer_manager_v1_interface, manager_version);
  } else if (strcmp(interface, wl_seat_interface.name) == 0 && !seat) {
    seat = wl_registry_bind(registry, name, &wl_seat_interface, 1);
  } else if (strcmp(interface, wl_output_interface.name) == 0 && !output) {
    // An agent desktop has exactly one output; its size is the coordinate space.
    output = wl_registry_bind(registry, name, &wl_output_interface, version < 2 ? version : 2);
    wl_output_add_listener(output, &output_listener, NULL);
  }
}

static void registry_global_remove(void *data, struct wl_registry *registry, uint32_t name) {}

static const struct wl_registry_listener registry_listener = {
    .global = registry_global,
    .global_remove = registry_global_remove,
};

static uint32_t now_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (uint32_t)(ts.tv_sec * 1000 + ts.tv_nsec / 1000000);
}

static void reply(const char *fmt, ...) {
  va_list args;
  va_start(args, fmt);
  vfprintf(stdout, fmt, args);
  va_end(args);
  fputc('\n', stdout);
  if (fflush(stdout) != 0 || ferror(stdout)) output_lost = true;
}

// Waits until the compositor has handled everything sent so far. A failure
// means the agent desktop is gone, which ends this process.
static void sync_or_die(void) {
  if (wl_display_roundtrip(display) < 0) {
    reply("err display connection lost");
    exit(2);
  }
}

static void pause_us(useconds_t us) {
  wl_display_flush(display);
  usleep(us);
}

static bool parse_int(const char *text, long min, long max, long *out) {
  if (!text) return false;
  char *end;
  errno = 0;
  long value = strtol(text, &end, 10);
  if (errno || end == text || *end != '\0' || value < min || value > max) return false;
  *out = value;
  return true;
}

static bool parse_button(const char *text, uint32_t *out) {
  if (!text || strcmp(text, "left") == 0) *out = BTN_LEFT;
  else if (strcmp(text, "right") == 0) *out = BTN_RIGHT;
  else if (strcmp(text, "middle") == 0) *out = BTN_MIDDLE;
  else if (strcmp(text, "back") == 0) *out = BTN_SIDE;
  else if (strcmp(text, "forward") == 0) *out = BTN_EXTRA;
  else {
    long code;
    if (!parse_int(text, BTN_MISC, BTN_TASK, &code)) return false;
    *out = (uint32_t)code;
  }
  return true;
}

static bool parse_point(const char *xs, const char *ys, uint32_t *x, uint32_t *y) {
  long lx, ly;
  if (!parse_int(xs, 0, (long)extent_width - 1, &lx) || !parse_int(ys, 0, (long)extent_height - 1, &ly)) return false;
  *x = (uint32_t)lx;
  *y = (uint32_t)ly;
  return true;
}

static void motion(uint32_t x, uint32_t y) {
  zwlr_virtual_pointer_v1_motion_absolute(pointer, now_ms(), x, y, extent_width, extent_height);
  zwlr_virtual_pointer_v1_frame(pointer);
}

static void button(uint32_t code, bool pressed) {
  zwlr_virtual_pointer_v1_button(pointer, now_ms(), code,
                                 pressed ? WL_POINTER_BUTTON_STATE_PRESSED : WL_POINTER_BUTTON_STATE_RELEASED);
  zwlr_virtual_pointer_v1_frame(pointer);
  int found = -1;
  for (int i = 0; i < held_count; i++)
    if (held[i] == code) found = i;
  if (pressed && found < 0 && held_count < MAX_HELD) held[held_count++] = code;
  if (!pressed && found >= 0) held[found] = held[--held_count];
}

static void scroll_axis(uint32_t axis, long steps) {
  if (steps == 0) return;
  // axis_source and axis_discrete are both version 1 requests (version 2 of
  // the manager only adds create_virtual_pointer_with_output).
  zwlr_virtual_pointer_v1_axis_source(pointer, WL_POINTER_AXIS_SOURCE_WHEEL);
  // 15 units per detent is what libinput reports for a physical wheel.
  zwlr_virtual_pointer_v1_axis_discrete(pointer, now_ms(), axis, wl_fixed_from_int(15 * (int)steps), (int32_t)steps);
  zwlr_virtual_pointer_v1_frame(pointer);
}

static void release_all(void) {
  while (held_count > 0) button(held[held_count - 1], false);
}

// Runs one command line. Returns NULL on success or the error text.
static const char *run(char *line) {
  char *argv[8];
  int argc = 0;
  for (char *token = strtok(line, " \t"); token && argc < 8; token = strtok(NULL, " \t")) argv[argc++] = token;
  if (argc == 0) return "empty command";
  const char *cmd = argv[0];
  uint32_t x, y, x2, y2, code;
  long n, m;

  if (strcmp(cmd, "ping") == 0 && argc == 1) return NULL;
  if (strcmp(cmd, "move") == 0 && argc == 3) {
    if (!parse_point(argv[1], argv[2], &x, &y)) return "point outside the desktop";
    motion(x, y);
    return NULL;
  }
  if ((strcmp(cmd, "down") == 0 || strcmp(cmd, "up") == 0) && argc <= 2) {
    if (!parse_button(argc == 2 ? argv[1] : NULL, &code)) return "unknown button";
    button(code, cmd[0] == 'd');
    return NULL;
  }
  if (strcmp(cmd, "click") == 0 && argc <= 3) {
    if (!parse_button(argc >= 2 ? argv[1] : NULL, &code)) return "unknown button";
    n = 1;
    if (argc == 3 && !parse_int(argv[2], 1, 3, &n)) return "count must be 1-3";
    for (long i = 0; i < n; i++) {
      if (i > 0) pause_us(CLICK_GAP_US);
      button(code, true);
      sync_or_die();
      pause_us(CLICK_HOLD_US);
      button(code, false);
    }
    return NULL;
  }
  if (strcmp(cmd, "scroll") == 0 && argc == 3) {
    if (!parse_int(argv[1], -100, 100, &n) || !parse_int(argv[2], -100, 100, &m)) return "steps must be -100..100";
    scroll_axis(WL_POINTER_AXIS_HORIZONTAL_SCROLL, n);
    scroll_axis(WL_POINTER_AXIS_VERTICAL_SCROLL, m);
    return NULL;
  }
  if (strcmp(cmd, "drag") == 0 && (argc == 5 || argc == 6)) {
    if (!parse_point(argv[1], argv[2], &x, &y) || !parse_point(argv[3], argv[4], &x2, &y2))
      return "point outside the desktop";
    if (!parse_button(argc == 6 ? argv[5] : NULL, &code)) return "unknown button";
    motion(x, y);
    sync_or_die();
    button(code, true);
    sync_or_die();
    // Toolkits only start a drag after seeing motion with the button held.
    for (int i = 1; i <= DRAG_STEPS; i++) {
      pause_us(DRAG_STEP_US);
      motion((uint32_t)((int64_t)x + ((int64_t)x2 - x) * i / DRAG_STEPS),
             (uint32_t)((int64_t)y + ((int64_t)y2 - y) * i / DRAG_STEPS));
    }
    sync_or_die();
    pause_us(DRAG_STEP_US);
    button(code, false);
    return NULL;
  }
  if (strcmp(cmd, "extent") == 0 && argc == 3) {
    if (!parse_int(argv[1], 1, 65535, &n) || !parse_int(argv[2], 1, 65535, &m)) return "extent must be 1-65535";
    extent_width = (uint32_t)n;
    extent_height = (uint32_t)m;
    return NULL;
  }
  return "unknown command or wrong arguments";
}

int main(void) {
  // A closed stdout must not kill us before release_all(); reply() notices instead.
  signal(SIGPIPE, SIG_IGN);
  setvbuf(stdout, NULL, _IOLBF, 0);
  if (!getenv("WAYLAND_DISPLAY")) {
    reply("err WAYLAND_DISPLAY is not set");
    return 1;
  }
  display = wl_display_connect(NULL);
  if (!display) {
    reply("err cannot connect to %s", getenv("WAYLAND_DISPLAY"));
    return 1;
  }
  struct wl_registry *registry = wl_display_get_registry(display);
  wl_registry_add_listener(registry, &registry_listener, NULL);
  wl_display_roundtrip(display);
  wl_display_roundtrip(display);
  if (!manager) {
    reply("err compositor has no zwlr_virtual_pointer_manager_v1");
    return 1;
  }
  if (mode_width <= 0 || mode_height <= 0) {
    reply("err no output");
    return 1;
  }
  extent_width = (uint32_t)(mode_width / output_scale);
  extent_height = (uint32_t)(mode_height / output_scale);
  pointer = zwlr_virtual_pointer_manager_v1_create_virtual_pointer(manager, seat);
  sync_or_die();
  reply("ready %u %u", extent_width, extent_height);

  char line[512];
  while (!output_lost && fgets(line, sizeof line, stdin)) {
    size_t len = strlen(line);
    if (len > 0 && line[len - 1] != '\n' && !feof(stdin)) {
      // Overlong line: drop the rest so the next command starts clean.
      int c;
      while ((c = getchar()) != EOF && c != '\n') {}
      reply("err line too long");
      continue;
    }
    while (len > 0 && (line[len - 1] == '\n' || line[len - 1] == '\r')) line[--len] = '\0';
    const char *error = run(line);
    sync_or_die();
    if (error) reply("err %s", error);
    else reply("ok");
  }

  release_all();
  zwlr_virtual_pointer_v1_destroy(pointer);
  wl_display_roundtrip(display);
  wl_display_disconnect(display);
  return 0;
}

// H.264 through the ffmpeg executable: libav's ABI changes with every release,
// its command line doesn't.
//
// Pictures go in as Matroska, not raw, for one reason: every frame then has a
// timestamp we choose. A keyframe is asked for by jumping that clock ahead,
// which -force_key_frames turns into an IDR frame, so `refresh` costs one
// frame instead of a new encoder. Packets come out as FLV, whose tags say how
// long they are, so a packet is known to be complete the moment it is.
//
// The first picture is a blank one of our own: its packet says ffmpeg is up
// and this kind of encoder works here, and is thrown away.

#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <signal.h>
#include <spawn.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <unistd.h>

#include "screen.h"

extern char **environ;

// The environment for ffmpeg. LIBVA_DRIVER_NAME is set for the desktop's own
// GPU (nvidia, on hybrid machines), which is not the one VA-API is used on here.
static char **child_environment(void) {
  static char **list;
  if (list) return list;
  size_t count = 0, used = 0;
  while (environ[count]) count++;
  list = must(calloc(count + 1, sizeof *list));
  for (size_t i = 0; i < count; i++)
    if (strncmp(environ[i], "LIBVA_DRIVER_NAME=", 18) != 0) list[used++] = environ[i];
  return list;
}

// A jump of the clock this long is a request for a keyframe.
#define JUMP_MS 1000000
#define PIPE_SIZE (1 << 20)

// ---- which encoder --------------------------------------------------------------

struct candidate {
  const char *codec;
  char device[32];  // vaapi
};

static struct candidate candidates[12];
static size_t candidate_count, chosen;
static bool accepted;

static const char *ffmpeg_path(void) {
  static char found[4096];
  if (found[0]) return found;
  const char *given = getenv("KLEIN_FFMPEG");
  if (given && *given) {
    if (access(given, X_OK) != 0) return NULL;
    snprintf(found, sizeof found, "%s", given);
    return found;
  }
  // A service's PATH can miss the usual places.
  const char *path = getenv("PATH");
  char dirs[8192];
  snprintf(dirs, sizeof dirs, "%s:/usr/bin:/usr/local/bin:/run/current-system/sw/bin", path ? path : "");
  for (char *save, *dir = strtok_r(dirs, ":", &save); dir; dir = strtok_r(NULL, ":", &save)) {
    snprintf(found, sizeof found, "%s/ffmpeg", dir);
    if (access(found, X_OK) == 0) return found;
  }
  found[0] = '\0';
  return NULL;
}

bool encoder_available(void) { return ffmpeg_path() != NULL; }

static bool cache_path(char *out, size_t size, bool create) {
  const char *cache = getenv("XDG_CACHE_HOME"), *home = getenv("HOME");
  char dir[3900];
  if (cache && *cache == '/') snprintf(dir, sizeof dir, "%s", cache);
  else if (home && *home) snprintf(dir, sizeof dir, "%s/.cache", home);
  else return false;
  if (create) mkdir(dir, 0700);
  snprintf(out, size, "%s/klein", dir);
  if (create) mkdir(out, 0700);
  strncat(out, "/screen-encoder", size - strlen(out) - 1);
  return true;
}

// What worked last time, for this ffmpeg.
static void cache_line(char *out, size_t size, const struct candidate *candidate) {
  struct stat info = {0};
  stat(ffmpeg_path(), &info);
  snprintf(out, size, "%s %s %lld %s\n", candidate->codec, candidate->device[0] ? candidate->device : "-", (long long)info.st_mtime, ffmpeg_path());
}

static void add_candidate(const char *codec, const char *device) {
  if (candidate_count == sizeof candidates / sizeof *candidates) return;
  struct candidate *c = &candidates[candidate_count++];
  c->codec = codec;
  snprintf(c->device, sizeof c->device, "%s", device);
}

static void find_candidates(void) {
  if (candidate_count) return;
  const char *only = getenv("KLEIN_SCREEN_ENCODER");
  if (!only || strcmp(only, "h264_nvenc") == 0) {
    if (only || access("/dev/nvidiactl", F_OK) == 0) add_candidate("h264_nvenc", "");
  }
  if (!only || strcmp(only, "h264_vaapi") == 0) {
    for (int i = 128; i < 136; i++) {
      char device[32];
      snprintf(device, sizeof device, "/dev/dri/renderD%d", i);
      if (access(device, R_OK | W_OK) == 0) add_candidate("h264_vaapi", device);
    }
  }
  if (!only || strcmp(only, "libx264") == 0) add_candidate("libx264", "");
  if (!only || strcmp(only, "libopenh264") == 0) add_candidate("libopenh264", "");
  char path[4096], line[4300], last[4300] = "";
  if (only || !ffmpeg_path() || !cache_path(path, sizeof path, false)) return;
  FILE *file = fopen(path, "re");
  if (!file) return;
  if (!fgets(last, sizeof last, file)) last[0] = '\0';
  fclose(file);
  for (size_t i = 0; i < candidate_count; i++) {
    cache_line(line, sizeof line, &candidates[i]);
    if (strcmp(line, last) == 0) {
      // To the front, the rest behind it in their order.
      struct candidate first = candidates[i];
      memmove(&candidates[1], &candidates[0], i * sizeof *candidates);
      candidates[0] = first;
      return;
    }
  }
}

const char *encoder_name(const struct encoder *e) { return candidates[e->candidate].codec; }

bool encoder_reject(const struct encoder *e) {
  if (e->candidate == chosen) {
    note("%s doesn't work here", encoder_name(e));
    chosen++;
    accepted = false;
  }
  return chosen < candidate_count;
}

void encoder_accept(const struct encoder *e) {
  if (accepted || e->candidate != chosen) return;
  accepted = true;
  if (getenv("KLEIN_SCREEN_ENCODER")) return;
  char path[4096], line[4300];
  if (!cache_path(path, sizeof path, true)) return;
  cache_line(line, sizeof line, &candidates[chosen]);
  FILE *file = fopen(path, "we");
  if (!file) return;
  fputs(line, file);
  fclose(file);
}

// ---- starting -------------------------------------------------------------------

struct arguments {
  char *list[96];
  int count;
};

__attribute__((format(printf, 2, 3))) static void arg(struct arguments *a, const char *fmt, ...) {
  char text[4200];
  va_list args;
  va_start(args, fmt);
  vsnprintf(text, sizeof text, fmt, args);
  va_end(args);
  a->list[a->count++] = must(strdup(text));
}

static void add_args(struct arguments *a, const char *words) {
  char copy[512];
  snprintf(copy, sizeof copy, "%s", words);
  for (char *save, *word = strtok_r(copy, " ", &save); word; word = strtok_r(NULL, " ", &save)) arg(a, "%s", word);
}

static void codec_args(struct arguments *a, const struct candidate *c, int kbps, int fps) {
  // Three frames' worth of buffer: a keyframe may be bigger than its share,
  // but never holds up the ones behind it for long.
  int buffer = kbps * 3 / fps > 100 ? kbps * 3 / fps : 100;
  arg(a, "-c:v");
  arg(a, "%s", c->codec);
  if (strcmp(c->codec, "h264_nvenc") == 0) {
    add_args(a, "-preset p4 -tune ull -zerolatency 1 -delay 0 -rc cbr -multipass disabled -rc-lookahead 0 -bf 0 -forced-idr 1 -qmin 14 -profile:v high -g 1000000");
  } else if (strcmp(c->codec, "h264_vaapi") == 0) {
    add_args(a, "-async_depth 1 -rc_mode CBR -bf 0 -forced_idr 1 -profile:v high -g 1000000");
  } else if (strcmp(c->codec, "libx264") == 0) {
    add_args(a, "-preset superfast -tune zerolatency -forced-idr 1 -qmin 14 -sc_threshold 0 -profile:v high -g 1000000 -x264-params force-cfr=1");
  } else {
    // openh264 has no other way to a low delay, and no B-frames to turn off.
    add_args(a, "-rc_mode bitrate -allow_skip_frames 0 -g 1000000");
  }
  arg(a, "-b:v");
  arg(a, "%dk", kbps);
  arg(a, "-maxrate");
  arg(a, "%dk", kbps);
  arg(a, "-bufsize");
  arg(a, "%dk", buffer);
}

static bool spawn_ffmpeg(struct encoder *e) {
  const struct candidate *c = &candidates[e->candidate];
  struct arguments a = {0};
  arg(&a, "ffmpeg");
  add_args(&a, "-hide_banner -loglevel error -nostdin");
  if (c->device[0]) {
    arg(&a, "-vaapi_device");
    arg(&a, "%s", c->device);
  }
  add_args(&a, "-probesize 32 -analyzeduration 0 -fpsprobesize 0 -threads 1 -f matroska -i pipe:0 -an -sn -fps_mode passthrough");
  arg(&a, "-force_key_frames");
  arg(&a, "expr:if(isnan(prev_forced_t),1,gte(t,prev_forced_t+%d))", JUMP_MS / 1000 - 1);
  if (c->device[0]) add_args(&a, "-vf format=nv12,hwupload");
  codec_args(&a, c, e->kbps, e->fps);
  add_args(&a, "-color_range tv -colorspace bt709 -color_primaries bt709 -color_trc bt709 -flush_packets 1 -flvflags no_duration_filesize -f flv pipe:1");
  a.list[a.count] = NULL;

  int to[2] = {-1, -1}, from[2] = {-1, -1};
  bool ok = pipe2(to, O_CLOEXEC) == 0 && pipe2(from, O_CLOEXEC) == 0;
  if (ok) {
    posix_spawn_file_actions_t files;
    posix_spawnattr_t attributes;
    posix_spawn_file_actions_init(&files);
    posix_spawn_file_actions_adddup2(&files, to[0], 0);
    posix_spawn_file_actions_adddup2(&files, from[1], 1);
    posix_spawnattr_init(&attributes);
    sigset_t none, usual;
    sigemptyset(&none);
    sigemptyset(&usual);
    sigaddset(&usual, SIGPIPE);
    posix_spawnattr_setsigmask(&attributes, &none);
    posix_spawnattr_setsigdefault(&attributes, &usual);
    posix_spawnattr_setflags(&attributes, POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSIGDEF);
    int error = posix_spawn(&e->pid, ffmpeg_path(), &files, &attributes, a.list, child_environment());
    posix_spawn_file_actions_destroy(&files);
    posix_spawnattr_destroy(&attributes);
    if (error) {
      note("ffmpeg could not start: %s", strerror(error));
      ok = false;
    }
  }
  for (int i = 0; i < a.count; i++) free(a.list[i]);
  if (to[0] >= 0) close(to[0]);
  if (from[1] >= 0) close(from[1]);
  e->in = to[1];
  e->out = from[0];
  if (!ok) return false;
  fcntl(e->in, F_SETPIPE_SZ, PIPE_SIZE);
  fcntl(e->in, F_SETFL, O_NONBLOCK);
  fcntl(e->out, F_SETFL, O_NONBLOCK);
  return true;
}

// ---- Matroska -------------------------------------------------------------------

struct writer {
  uint8_t *data;
  size_t size;
};

static void put(struct writer *w, uint64_t value, int bytes) {
  for (int i = bytes - 1; i >= 0; i--) w->data[w->size++] = (uint8_t)(value >> (i * 8));
}

// An element's id, and its size in eight bytes.
static void element(struct writer *w, uint32_t id, uint64_t size) {
  put(w, id, id > 0xffffff ? 4 : id > 0xffff ? 3 : id > 0xff ? 2 : 1);
  put(w, 1ull << 56 | size, 8);
}

static void number(struct writer *w, uint32_t id, uint32_t value) {
  element(w, id, 4);
  put(w, value, 4);
}

static void text(struct writer *w, uint32_t id, const char *value) {
  element(w, id, strlen(value));
  memcpy(w->data + w->size, value, strlen(value));
  w->size += strlen(value);
}

// Opens an element whose size is filled in by close_element().
static size_t open_element(struct writer *w, uint32_t id) {
  element(w, id, 0);
  return w->size;
}

static void close_element(struct writer *w, size_t start) {
  struct writer size = {.data = w->data + start - 8};
  put(&size, 1ull << 56 | (w->size - start), 8);
}

static void file_head(struct writer *w, const struct encoder *e) {
  size_t ebml = open_element(w, 0x1A45DFA3);
  text(w, 0x4282, "matroska");
  number(w, 0x4287, 4);
  number(w, 0x4285, 2);
  close_element(w, ebml);
  put(w, 0x18538067, 4);
  put(w, 0x01ffffffffffffffull, 8);  // a segment of unknown size
  size_t info = open_element(w, 0x1549A966);
  number(w, 0x2AD7B1, 1000000);  // milliseconds
  close_element(w, info);
  size_t tracks = open_element(w, 0x1654AE6B), track = open_element(w, 0xAE);
  number(w, 0xD7, 1);
  number(w, 0x73C5, 1);
  number(w, 0x83, 1);
  number(w, 0x23E383, (uint32_t)(1000000000 / e->fps));
  text(w, 0x86, "V_UNCOMPRESSED");
  size_t video = open_element(w, 0xE0);
  number(w, 0xB0, (uint32_t)e->width);
  number(w, 0xBA, (uint32_t)e->height);
  text(w, 0x2EB524, "NV12");
  size_t colour = open_element(w, 0x55B0);
  number(w, 0x55B1, 1);  // BT.709 throughout,
  number(w, 0x55B9, 1);  // limited range
  number(w, 0x55BA, 1);
  number(w, 0x55BB, 1);
  close_element(w, colour);
  close_element(w, video);
  close_element(w, track);
  close_element(w, tracks);
}

static size_t picture_size(const struct encoder *e) { return (size_t)e->width * e->height * 3 / 2; }

void encoder_send(struct encoder *e, const uint8_t *picture, bool keyframe) {
  struct writer w = {.data = e->head};
  if (e->clock_ms == 0) file_head(&w, e);
  // A cluster of its own for every frame, so its size is known and the
  // demuxer hands it on without waiting for the next.
  e->clock_ms += keyframe ? JUMP_MS : (uint32_t)(1000 / e->fps);
  size_t block = 4 + picture_size(e);
  element(&w, 0x1F43B675, (1 + 8 + 4) + (1 + 8) + block);
  number(&w, 0xE7, e->clock_ms);
  element(&w, 0xA3, block);
  put(&w, 0x81000080, 4);  // track 1, at the cluster's time, a keyframe
  e->head_size = w.size;
  e->picture = picture;
  e->written = 0;
  e->total = w.size + picture_size(e);
  e->in_flight++;
  e->last_in = now_us();
}

bool encoder_writing(const struct encoder *e) { return e->written < e->total; }

bool encoder_write(struct encoder *e) {
  while (e->written < e->total) {
    struct iovec parts[2];
    int count = 0;
    if (e->written < e->head_size) parts[count++] = (struct iovec){e->head + e->written, e->head_size - e->written};
    size_t from = e->written > e->head_size ? e->written - e->head_size : 0;
    parts[count++] = (struct iovec){(void *)(e->picture + from), picture_size(e) - from};
    ssize_t n = writev(e->in, parts, count);
    if (n < 0) return errno == EAGAIN || errno == EINTR;
    e->written += (size_t)n;
  }
  return true;
}

// ---- FLV ------------------------------------------------------------------------

static const uint8_t start_code[4] = {0, 0, 0, 1};

// SPS and PPS out of an AVCDecoderConfigurationRecord.
static bool read_parameters(struct encoder *e, const uint8_t *data, size_t size) {
  if (size < 7) return false;
  e->length_bytes = (data[4] & 3) + 1;
  free(e->parameters);
  e->parameters = must(malloc(size + 4 * 64));
  e->parameters_size = 0;
  size_t at = 5;
  for (int kind = 0; kind < 2; kind++) {
    if (at >= size) return false;
    int count = data[at++] & (kind == 0 ? 31 : 255);
    if (count > 32) return false;
    while (count-- > 0) {
      if (at + 2 > size) return false;
      size_t length = (size_t)data[at] << 8 | data[at + 1];
      at += 2;
      if (at + length > size) return false;
      memcpy(e->parameters + e->parameters_size, start_code, 4);
      memcpy(e->parameters + e->parameters_size + 4, data + at, length);
      e->parameters_size += length + 4;
      at += length;
    }
  }
  return true;
}

static bool read_access_unit(struct encoder *e, const uint8_t *data, size_t size, bool keyframe,
                             void (*packet)(struct encoder *, struct packet *)) {
  if (e->length_bytes == 0) return false;
  // Every NAL unit grows by at most three bytes, and is at least one long.
  uint8_t *out = must(malloc(e->parameters_size + size * 4 + 4));
  size_t used = 0;
  // Some drivers write parameter sets of their own into the stream, which are
  // then the right ones; the others leave them to the file header.
  bool own = false;
  for (int pass = 0; pass < 2; pass++) {
    if (pass == 1 && keyframe && !own) {
      memcpy(out, e->parameters, e->parameters_size);
      used = e->parameters_size;
    }
    for (size_t at = 0; at + e->length_bytes <= size;) {
      size_t length = 0;
      for (int i = 0; i < e->length_bytes; i++) length = length << 8 | data[at + i];
      at += (size_t)e->length_bytes;
      if (length > size - at) {
        free(out);
        return false;
      }
      int type = length ? data[at] & 31 : 12;
      if (pass == 0) {
        own = own || type == 7;
      } else if (type != 9 && type != 12) {  // delimiters and padding say nothing here
        memcpy(out + used, start_code, 4);
        memcpy(out + used + 4, data + at, length);
        used += length + 4;
      }
      at += length;
    }
  }
  struct packet done = {.data = out, .size = used, .keyframe = keyframe};
  if (e->in_flight > 0) e->in_flight--;
  else note("the encoder sent a packet no frame was waiting for");
  if (e->warm) {
    packet(e, &done);
  } else {
    e->warm = true;
    free((void *)e->picture);
    e->picture = NULL;
  }
  free(out);
  return true;
}

bool encoder_read(struct encoder *e, void (*packet)(struct encoder *, struct packet *)) {
  for (;;) {
    if (e->received_room - e->received_size < 65536) {
      e->received_room = e->received_room ? e->received_room * 2 : 1 << 18;
      e->received = must(realloc(e->received, e->received_room));
    }
    ssize_t n = read(e->out, e->received + e->received_size, e->received_room - e->received_size);
    if (n == 0) return false;
    if (n < 0) {
      if (errno == EINTR) continue;
      if (errno == EAGAIN) break;
      return false;
    }
    e->received_size += (size_t)n;
  }
  size_t at = 0;
  if (e->skip) {  // the file header, and the size before the first tag
    if (e->received_size < e->skip) return true;
    if (memcmp(e->received, "FLV", 3) != 0) return false;
    at = e->skip;
    e->skip = 0;
  }
  while (e->received_size - at >= 11) {
    const uint8_t *tag = e->received + at;
    size_t size = (size_t)tag[1] << 16 | (size_t)tag[2] << 8 | tag[3];
    if (e->received_size - at < 11 + size + 4) break;
    const uint8_t *data = tag + 11;
    if (tag[0] == 9 && size > 5 && (data[0] & 0x8f) == 7) {
      if (data[1] == 0 && !read_parameters(e, data + 5, size - 5)) return false;
      if (data[1] == 1 && !read_access_unit(e, data + 5, size - 5, data[0] >> 4 == 1, packet)) return false;
    }
    at += 11 + size + 4;
  }
  memmove(e->received, e->received + at, e->received_size - at);
  e->received_size -= at;
  return true;
}

// ---- life -----------------------------------------------------------------------

struct encoder *encoder_start(int width, int height, int kbps, int fps) {
  find_candidates();
  if (chosen >= candidate_count || !ffmpeg_path()) return NULL;
  struct encoder *e = must(calloc(1, sizeof *e));
  e->width = width;
  e->height = height;
  e->kbps = kbps;
  e->fps = fps;
  e->candidate = chosen;
  e->skip = 9 + 4;
  e->in = e->out = -1;
  e->started = now_us();
  if (!spawn_ffmpeg(e)) {
    encoder_stop(e);
    return NULL;
  }
  // Mid grey: any picture does.
  uint8_t *blank = must(malloc(picture_size(e)));
  memset(blank, 128, picture_size(e));
  encoder_send(e, blank, false);
  return e;
}

void encoder_stop(struct encoder *e) {
  if (!e) return;
  if (e->in >= 0) close(e->in);
  if (e->out >= 0) close(e->out);
  // It has nothing left worth finishing. The main loop reaps it.
  if (e->pid > 0) kill(e->pid, SIGKILL);
  if (!e->warm) free((void *)e->picture);
  free(e->received);
  free(e->parameters);
  free(e);
}

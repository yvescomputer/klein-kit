// klein-screen's parts. See klein-screen.c for what the program is.

#ifndef KLEIN_SCREEN_H
#define KLEIN_SCREEN_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

uint64_t now_us(void);
// Diagnostics on stderr. Never a key, text, password or window title.
void note(const char *fmt, ...) __attribute__((format(printf, 1, 2)));
__attribute__((noreturn)) void out_of_memory(void);
void *must(void *pointer);

// ---- picture.c: a captured buffer to the NV12 the encoder takes --------------

enum pixels { PIXELS_BGRX, PIXELS_RGBX, PIXELS_XRGB30, PIXELS_XBGR30, PIXELS_BGR24, PIXELS_RGB24 };

struct layout {
  enum pixels pixels;
  int width, height, stride;  // of the buffer, before the transform
  int transform;              // enum wl_output_transform
  bool y_invert;
};

// Where the pixel at `x`, `y` of the upright picture is in a buffer of `width` x `height`.
void turned(int transform, int width, int height, int x, int y, int *to_x, int *to_y);

struct scaler;

// The size a `width` x `height` screen is sent at to a `view_width` x
// `view_height` viewer: its shape, even, never larger than it is.
void fit(int width, int height, int view_width, int view_height, int *out_width, int *out_height);
struct scaler *scaler_new(const struct layout *layout, int width, int height);
void scaler_free(struct scaler *scaler);
// Converts what differs between `now` and `before` (everything without it).
// False when nothing did.
bool scaler_run(struct scaler *scaler, const uint8_t *now, const uint8_t *before, uint8_t *nv12);

// ---- encoder.c: ffmpeg as an H.264 encoder ------------------------------------

struct packet {
  uint8_t *data;  // Annex B
  size_t size;
  bool keyframe;
};

struct encoder {
  pid_t pid;
  int in, out;
  int width, height, kbps, fps;
  size_t candidate;
  uint64_t started, last_in;
  // Being written: a small head, then the caller's picture.
  uint8_t head[512];
  size_t head_size, written, total;
  const uint8_t *picture;
  uint32_t clock_ms;
  int in_flight;  // frames without their packet
  bool warm;      // its first packet came, so ffmpeg is up and the encoder works
  uint8_t *received;
  size_t received_size, received_room, skip;
  uint8_t *parameters;  // SPS and PPS, Annex B
  size_t parameters_size;
  int length_bytes;
};

bool encoder_available(void);
// Starts the kind that worked last, or the next that may.
struct encoder *encoder_start(int width, int height, int kbps, int fps);
const char *encoder_name(const struct encoder *encoder);
// The kind this one is doesn't work here: use the next. False when none is left.
bool encoder_reject(const struct encoder *encoder);
void encoder_accept(const struct encoder *encoder);
bool encoder_writing(const struct encoder *encoder);
// `picture` must stay as it is until encoder_writing() is false.
void encoder_send(struct encoder *encoder, const uint8_t *picture, bool keyframe);
// These return false when ffmpeg is gone.
bool encoder_write(struct encoder *encoder);
bool encoder_read(struct encoder *encoder, void (*packet)(struct encoder *, struct packet *));
void encoder_stop(struct encoder *encoder);

// ---- keys.c -------------------------------------------------------------------

enum { MOD_SHIFT = 1, MOD_CAPS = 2, MOD_CTRL = 4, MOD_ALT = 8, MOD_LOGO = 64 };

// The evdev key of a KeyboardEvent.code, 0 when there is none.
uint32_t key_of_code(const char *code);
// The modifier a key is, 0 for the rest.
uint32_t key_modifier(uint32_t key);
// The key that types an ASCII character on a US keyboard, 0 when none does.
uint32_t key_of_ascii(uint32_t c, bool *shift);
extern const char us_keymap[];
// Keys a generated keymap can use, printable ones on every keyboard so that no
// program takes them for Escape or Backspace.
extern const uint16_t spare_keys[];
extern const size_t spare_key_count;
// A keymap where spare_keys[i] types characters[i]. The caller frees it.
char *keymap_for(const uint32_t *characters, size_t count);

// ---- png.c --------------------------------------------------------------------

// A PNG, base64, of straight-alpha RGBA. The caller frees it.
char *png_base64(const uint8_t *rgba, int width, int height);

#endif

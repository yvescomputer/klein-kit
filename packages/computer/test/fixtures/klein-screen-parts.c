// Checks klein-screen's picture and keyboard code without a compositor.
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "screen.h"

void note(const char *fmt, ...) {}
void out_of_memory(void) { abort(); }
void *must(void *pointer) { return pointer ? pointer : (abort(), NULL); }
uint64_t now_us(void) { return 0; }

#define CHECK(what) do { if (!(what)) { printf("line %d: %s\n", __LINE__, #what); failed = 1; } } while (0)
static int failed;

enum { W = 640, H = 400 };
static const uint8_t quarters[4][3] = {{255, 0, 0}, {0, 255, 0}, {0, 0, 255}, {128, 128, 128}};

// The upright picture is four quarters; `buffer` gets it the way a compositor would.
static uint8_t *draw(const struct layout *l) {
  uint8_t *buffer = calloc((size_t)l->stride, l->height);
  bool sideways = l->transform & 1;
  int width = sideways ? l->height : l->width, height = sideways ? l->width : l->height;
  for (int y = 0; y < height; y++) {
    for (int x = 0; x < width; x++) {
      const uint8_t *c = quarters[(y >= height / 2) * 2 + (x >= width / 2)];
      int at_x, at_y;
      turned(l->transform, l->width, l->height, x, y, &at_x, &at_y);
      if (l->y_invert) at_y = l->height - 1 - at_y;
      uint8_t *row = buffer + (size_t)at_y * l->stride;
      uint32_t r = c[0], g = c[1], b = c[2], wide;
      switch (l->pixels) {
        case PIXELS_BGRX: memcpy(row + at_x * 4, (uint8_t[]){b, g, r, 0}, 4); break;
        case PIXELS_RGBX: memcpy(row + at_x * 4, (uint8_t[]){r, g, b, 0}, 4); break;
        case PIXELS_XRGB30: wide = (r * 1023 / 255) << 20 | (g * 1023 / 255) << 10 | b * 1023 / 255; memcpy(row + at_x * 4, &wide, 4); break;
        case PIXELS_XBGR30: wide = (b * 1023 / 255) << 20 | (g * 1023 / 255) << 10 | r * 1023 / 255; memcpy(row + at_x * 4, &wide, 4); break;
        case PIXELS_BGR24: memcpy(row + at_x * 3, (uint8_t[]){b, g, r}, 3); break;
        case PIXELS_RGB24: memcpy(row + at_x * 3, (uint8_t[]){r, g, b}, 3); break;
      }
    }
  }
  return buffer;
}

static bool near(int a, int b) { return abs(a - b) <= 2; }

// BT.709, limited range: what the stream says it is.
static void check_quarters(const uint8_t *nv12, int width, int height) {
  static const uint8_t yuv[4][3] = {{63, 102, 240}, {173, 42, 26}, {32, 240, 118}, {126, 128, 128}};
  for (int q = 0; q < 4; q++) {
    int x = (q % 2 ? width * 3 / 4 : width / 4) & ~1, y = (q / 2 ? height * 3 / 4 : height / 4) & ~1;
    const uint8_t *uv = nv12 + (size_t)width * height + (size_t)y / 2 * width + x;
    int luma = nv12[(size_t)y * width + x];
    if (!near(luma, yuv[q][0]) || !near(uv[0], yuv[q][1]) || !near(uv[1], yuv[q][2])) {
      printf("quarter %d is %d %d %d, not %d %d %d\n", q, luma, uv[0], uv[1], yuv[q][0], yuv[q][1], yuv[q][2]);
      failed = 1;
    }
  }
}

static void pictures(void) {
  for (int pixels = PIXELS_BGRX; pixels <= PIXELS_RGB24; pixels++) {
    for (int transform = 0; transform < 8; transform++) {
      for (int inverted = 0; inverted < 2; inverted++) {
        // Rows often end in padding.
        struct layout l = {.pixels = pixels, .width = W, .height = H, .stride = W * 4 + 64, .transform = transform, .y_invert = inverted};
        int width, height;
        fit(transform & 1 ? H : W, transform & 1 ? W : H, 420, 420, &width, &height);
        CHECK(width % 2 == 0 && height % 2 == 0 && width <= 420 && height <= 420);
        uint8_t *buffer = draw(&l), *nv12 = malloc((size_t)width * height * 3 / 2);
        struct scaler *s = scaler_new(&l, width, height);
        CHECK(scaler_run(s, buffer, NULL, nv12));
        check_quarters(nv12, width, height);
        if (failed) printf("pixels %d, transform %d, inverted %d\n", pixels, transform, inverted);
        // The same again is nothing new, one pixel is.
        uint8_t *before = malloc((size_t)l.stride * H);
        memcpy(before, buffer, (size_t)l.stride * H);
        CHECK(!scaler_run(s, buffer, before, nv12));
        buffer[(size_t)l.stride * (H / 3) + 300] ^= 0x7f;
        CHECK(scaler_run(s, buffer, before, nv12));
        uint8_t *whole = malloc((size_t)width * height * 3 / 2);
        CHECK(scaler_run(s, buffer, NULL, whole));
        CHECK(memcmp(whole, nv12, (size_t)width * height * 3 / 2) == 0);
        scaler_free(s);
        free(buffer);
        free(before);
        free(nv12);
        free(whole);
        if (failed) return;
      }
    }
  }
}

static void sizes(void) {
  int w, h;
  fit(3840, 2160, 2556, 1179, &w, &h);
  CHECK(w == 2096 && h == 1178);
  // Never larger than the screen.
  fit(1280, 800, 3000, 3000, &w, &h);
  CHECK(w == 1280 && h == 800);
  fit(1367, 767, 5000, 5000, &w, &h);
  CHECK(w % 2 == 0 && h % 2 == 0 && w <= 1367 && h <= 767);
}

static void keys(void) {
  bool shift;
  CHECK(key_of_code("KeyZ") == 44);
  CHECK(key_of_code("Enter") == 28);
  CHECK(key_of_code("ArrowLeft") == 105);
  CHECK(key_of_code("Nonsense") == 0);
  CHECK(key_modifier(key_of_code("ShiftLeft")) == MOD_SHIFT);
  CHECK(key_modifier(key_of_code("MetaLeft")) == MOD_LOGO);
  CHECK(key_modifier(key_of_code("KeyA")) == 0);
  for (uint32_t c = 32; c < 127; c++) CHECK(key_of_ascii(c, &shift) != 0);
  CHECK(key_of_ascii('a', &shift) == 30 && !shift);
  CHECK(key_of_ascii('A', &shift) == 30 && shift);
  CHECK(key_of_ascii('|', &shift) == 43 && shift);
  CHECK(key_of_ascii(0xfc, &shift) == 0);
}

int main(void) {
  sizes();
  pictures();
  keys();
  return failed;
}

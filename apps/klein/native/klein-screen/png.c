// Just enough PNG for a cursor: stored (uncompressed) deflate blocks, so no
// zlib. Cursors are a few kilobytes.

#include <stdlib.h>
#include <string.h>

#include "screen.h"

struct bytes {
  uint8_t *data;
  size_t size;
};

static void put32(uint8_t *to, uint32_t value) {
  to[0] = (uint8_t)(value >> 24);
  to[1] = (uint8_t)(value >> 16);
  to[2] = (uint8_t)(value >> 8);
  to[3] = (uint8_t)value;
}

static void chunk(struct bytes *out, const char *type, const uint8_t *data, size_t size) {
  uint8_t *at = out->data + out->size;
  put32(at, (uint32_t)size);
  memcpy(at + 4, type, 4);
  if (size) memcpy(at + 8, data, size);
  uint32_t crc = 0xffffffff;
  for (size_t i = 4; i < size + 8; i++) {
    crc ^= at[i];
    for (int bit = 0; bit < 8; bit++) crc = crc & 1 ? (crc >> 1) ^ 0xedb88320 : crc >> 1;
  }
  put32(at + 8 + size, ~crc);
  out->size += size + 12;
}

char *png_base64(const uint8_t *rgba, int width, int height) {
  size_t row = (size_t)width * 4 + 1, raw_size = row * height;
  uint8_t *raw = must(malloc(raw_size));
  for (int y = 0; y < height; y++) {
    raw[y * row] = 0;
    memcpy(raw + y * row + 1, rgba + (size_t)y * width * 4, row - 1);
  }
  size_t blocks = raw_size / 65535 + 1;
  uint8_t *deflated = must(malloc(raw_size + blocks * 5 + 6)), *to = deflated;
  *to++ = 0x78;
  *to++ = 0x01;
  uint32_t a = 1, b = 0;
  for (size_t at = 0; at < raw_size;) {
    size_t n = raw_size - at < 65535 ? raw_size - at : 65535;
    *to++ = at + n == raw_size;
    *to++ = (uint8_t)n;
    *to++ = (uint8_t)(n >> 8);
    *to++ = (uint8_t)~n;
    *to++ = (uint8_t)(~n >> 8);
    memcpy(to, raw + at, n);
    to += n;
    for (size_t i = 0; i < n; i++) {
      a = (a + raw[at + i]) % 65521;
      b = (b + a) % 65521;
    }
    at += n;
  }
  put32(to, b << 16 | a);
  to += 4;
  size_t deflated_size = (size_t)(to - deflated);

  struct bytes png = {.data = must(malloc(deflated_size + 128))};
  memcpy(png.data, "\x89PNG\r\n\x1a\n", 8);
  png.size = 8;
  uint8_t header[13] = {0};
  put32(header, (uint32_t)width);
  put32(header + 4, (uint32_t)height);
  header[8] = 8;
  header[9] = 6;
  chunk(&png, "IHDR", header, sizeof header);
  chunk(&png, "IDAT", deflated, deflated_size);
  chunk(&png, "IEND", NULL, 0);

  static const char digits[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  char *text = must(malloc(png.size / 3 * 4 + 5)), *c = text;
  for (size_t i = 0; i < png.size; i += 3) {
    size_t left = png.size - i;
    uint32_t v = (uint32_t)png.data[i] << 16 | (left > 1 ? (uint32_t)png.data[i + 1] << 8 : 0) | (left > 2 ? png.data[i + 2] : 0);
    *c++ = digits[v >> 18];
    *c++ = digits[v >> 12 & 63];
    *c++ = left > 1 ? digits[v >> 6 & 63] : '=';
    *c++ = left > 2 ? digits[v & 63] : '=';
  }
  *c = '\0';
  free(raw);
  free(deflated);
  free(png.data);
  return text;
}

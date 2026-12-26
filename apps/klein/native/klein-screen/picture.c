// Scales a captured buffer down with an area average (which keeps small text
// readable) and converts it to NV12, BT.709 limited range. Works in strips
// spread over a few threads, and only on strips that changed: comparing two
// frames costs a fraction of converting one, and doesn't rely on what the
// compositor calls damage.

#include <pthread.h>
#include <stdatomic.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "screen.h"

#if defined(__x86_64__) && defined(__GNUC__) && !defined(__clang__)
#define FAST __attribute__((target_clones("avx2", "default"), optimize("O3")))
#else
#define FAST
#endif

#define STRIP 16  // output rows per strip, even
#define MAX_THREADS 6
#define MAX_WIDTH 2560

struct span {
  int first, count;
  const uint16_t *weights;  // sum 256
};

struct scaler {
  struct layout in;
  int width, height;          // out
  int up_width, up_height;    // in, upright
  int bytes;                  // per pixel
  bool rotated;               // needs the upright copy
  uint8_t *upright[2];        // [current] is the last frame's
  int current;
  struct span *columns, *rows;
  uint16_t *weights;
  // The running job.
  const uint8_t *now, *before;
  int now_stride;
  uint8_t *nv12;
  atomic_int changed;
};

void fit(int width, int height, int view_width, int view_height, int *out_width, int *out_height) {
  if (view_width > MAX_WIDTH) view_width = MAX_WIDTH;
  double scale = 1;
  if ((double)view_width / width < scale) scale = (double)view_width / width;
  if ((double)view_height / height < scale) scale = (double)view_height / height;
  int w = ((int)(width * scale + 0.5)) & ~1, h = ((int)(height * scale + 0.5)) & ~1;
  // Hardware encoders refuse very small pictures.
  *out_width = w < 160 ? (width < 160 ? width & ~1 : 160) : w;
  *out_height = h < 96 ? (height < 96 ? height & ~1 : 96) : h;
}

// ---- threads ------------------------------------------------------------------

typedef void (*strip_fn)(struct scaler *, int strip);

static struct {
  pthread_mutex_t lock;
  pthread_cond_t work, done;
  int threads, busy;
  unsigned generation;
  strip_fn run;
  struct scaler *scaler;
  int strips;
  atomic_int next;
} pool = {.lock = PTHREAD_MUTEX_INITIALIZER, .work = PTHREAD_COND_INITIALIZER, .done = PTHREAD_COND_INITIALIZER, .threads = -1};

static void take_strips(void) {
  for (int i; (i = atomic_fetch_add(&pool.next, 1)) < pool.strips;) pool.run(pool.scaler, i);
}

static void *worker(void *arg) {
  unsigned seen = 0;
  pthread_mutex_lock(&pool.lock);
  for (;;) {
    while (pool.generation == seen) pthread_cond_wait(&pool.work, &pool.lock);
    seen = pool.generation;
    pthread_mutex_unlock(&pool.lock);
    take_strips();
    pthread_mutex_lock(&pool.lock);
    if (--pool.busy == 0) pthread_cond_signal(&pool.done);
  }
  return NULL;
}

static void in_strips(struct scaler *s, strip_fn run, int rows) {
  if (pool.threads < 0) {
    long cores = sysconf(_SC_NPROCESSORS_ONLN);
    int want = cores >= 12 ? MAX_THREADS : cores >= 4 ? (int)cores / 2 : 1;
    pool.threads = 0;
    // This thread works too.
    for (int i = 1; i < want; i++) {
      pthread_t thread;
      if (pthread_create(&thread, NULL, worker, NULL) != 0) break;
      pthread_detach(thread);
      pool.threads++;
    }
  }
  pthread_mutex_lock(&pool.lock);
  pool.run = run;
  pool.scaler = s;
  pool.strips = (rows + STRIP - 1) / STRIP;
  atomic_store(&pool.next, 0);
  pool.busy = pool.threads;
  pool.generation++;
  pthread_cond_broadcast(&pool.work);
  pthread_mutex_unlock(&pool.lock);
  take_strips();
  pthread_mutex_lock(&pool.lock);
  while (pool.busy > 0) pthread_cond_wait(&pool.done, &pool.lock);
  pthread_mutex_unlock(&pool.lock);
}

// ---- turning ------------------------------------------------------------------

// wl_output.transform says how far the picture is turned counter-clockwise in
// the buffer, after mirroring for the flipped ones.
inline void turned(int transform, int width, int height, int x, int y, int *to_x, int *to_y) {
  switch (transform) {
    case 1: *to_x = y; *to_y = height - 1 - x; break;
    case 2: *to_x = width - 1 - x; *to_y = height - 1 - y; break;
    case 3: *to_x = width - 1 - y; *to_y = x; break;
    case 4: *to_x = width - 1 - x; *to_y = y; break;
    case 5: *to_x = y; *to_y = x; break;
    case 6: *to_x = x; *to_y = height - 1 - y; break;
    case 7: *to_x = width - 1 - y; *to_y = height - 1 - x; break;
    default: *to_x = x; *to_y = y; break;
  }
}

// Writes an upright copy of a rotated or mirrored output. A strip of output
// rows reads short runs of many input rows, which stays inside the cache.
static void turn_strip(struct scaler *s, int strip) {
  int w = s->up_width, bw = s->in.width, bh = s->in.height, n = s->bytes;
  int y0 = strip * STRIP, y1 = y0 + STRIP < s->up_height ? y0 + STRIP : s->up_height;
  uint8_t *out = s->upright[!s->current];
  for (int x = 0; x < w; x++) {
    for (int y = y0; y < y1; y++) {
      int bx, by;
      turned(s->in.transform, bw, bh, x, y, &bx, &by);
      const uint8_t *from = s->now + (ptrdiff_t)by * s->now_stride + bx * n;
      uint8_t *to = out + ((size_t)y * w + x) * n;
      if (n == 4) memcpy(to, from, 4);
      else memcpy(to, from, 3);
    }
  }
}

// ---- scaling and colour ---------------------------------------------------------

typedef uint16_t v4u16 __attribute__((vector_size(8)));
typedef uint32_t v4u32 __attribute__((vector_size(16)));

// One input row as four bytes per pixel, in blue, green, red or red, green, blue order.
static inline const uint8_t *unpack(const struct scaler *s, const uint8_t *row, uint8_t *scratch) {
  int w = s->up_width;
  if (s->in.pixels == PIXELS_BGRX || s->in.pixels == PIXELS_RGBX) return row;
  if (s->bytes == 3) {
    for (int x = 0; x < w; x++) {
      scratch[x * 4] = row[x * 3];
      scratch[x * 4 + 1] = row[x * 3 + 1];
      scratch[x * 4 + 2] = row[x * 3 + 2];
      scratch[x * 4 + 3] = 0;
    }
    return scratch;
  }
  const uint32_t *in = (const uint32_t *)row;
  uint32_t *out = (uint32_t *)scratch;
  for (int x = 0; x < w; x++) out[x] = ((in[x] >> 2) & 0xff) | ((in[x] >> 4) & 0xff00) | ((in[x] >> 6) & 0xff0000);
  return scratch;
}

FAST static void convert_strip(struct scaler *s, int strip) {
  int w = s->width, sw = s->up_width;
  int y0 = strip * STRIP, y1 = y0 + STRIP < s->height ? y0 + STRIP : s->height;
  int from = s->rows[y0].first, to = s->rows[y1 - 1].first + s->rows[y1 - 1].count;
  if (s->before) {
    bool same = true;
    for (int y = from; same && y < to; y++)
      same = memcmp(s->now + (ptrdiff_t)y * s->now_stride, s->before + (ptrdiff_t)y * s->now_stride, (size_t)sw * s->bytes) == 0;
    if (same) return;
  }
  atomic_store(&s->changed, 1);

  // First byte blue (or red), as laid out in memory.
  static _Thread_local uint16_t *sums;
  static _Thread_local uint8_t *scratch;
  static _Thread_local int room;
  if (room < sw) {
    free(sums);
    free(scratch);
    sums = must(aligned_alloc(64, ((size_t)sw * 8 + 127) & ~(size_t)63));
    scratch = must(aligned_alloc(64, ((size_t)sw * 4 + 127) & ~(size_t)63));
    room = sw;
  }
  int32_t line[2][3][MAX_WIDTH + 16];
  bool red_first = s->in.pixels == PIXELS_RGBX || s->in.pixels == PIXELS_XBGR30 || s->in.pixels == PIXELS_RGB24;

  for (int y = y0; y < y1; y++) {
    const struct span *row = &s->rows[y];
    size_t n = (size_t)sw * 4;
    uint16_t *restrict sum = sums;
    for (int i = 0; i < row->count; i++) {
      const uint8_t *restrict in = unpack(s, s->now + (ptrdiff_t)(row->first + i) * s->now_stride, scratch);
      uint16_t weight = row->weights[i];
      if (i == 0)
        for (size_t x = 0; x < n; x++) sum[x] = (uint16_t)(in[x] * weight);
      else
        for (size_t x = 0; x < n; x++) sum[x] = (uint16_t)(sum[x] + in[x] * weight);
    }
    int32_t(*to_line)[MAX_WIDTH + 16] = line[y & 1];
    int32_t *restrict r = to_line[red_first ? 0 : 2], *restrict g = to_line[1], *restrict b = to_line[red_first ? 2 : 0];
    int32_t *restrict first = to_line[0], *restrict third = to_line[2];
    // Averages, 8.8 fixed point.
    for (int x = 0; x < w; x++) {
      const struct span *column = &s->columns[x];
      const uint16_t *in = sums + (size_t)column->first * 4;
      v4u32 total = {128, 128, 128, 128};
      for (int i = 0; i < column->count; i++) {
        v4u16 pixel;
        memcpy(&pixel, in + i * 4, 8);
        total += __builtin_convertvector(pixel, v4u32) * column->weights[i];
      }
      total >>= 8;
      first[x] = (int32_t)total[0];
      g[x] = (int32_t)total[1];
      third[x] = (int32_t)total[2];
    }
    uint8_t *restrict luma = s->nv12 + (size_t)y * w;
    for (int x = 0; x < w; x++) luma[x] = (uint8_t)((2992 * r[x] + 10064 * g[x] + 1016 * b[x] + (16 << 22) + (1 << 21)) >> 22);
    if (y & 1) {
      const int32_t *r0 = line[0][red_first ? 0 : 2], *g0 = line[0][1], *b0 = line[0][red_first ? 2 : 0];
      const int32_t *r1 = line[1][red_first ? 0 : 2], *g1 = line[1][1], *b1 = line[1][red_first ? 2 : 0];
      uint8_t *restrict chroma = s->nv12 + (size_t)s->height * w + (size_t)(y / 2) * w;
      for (int x = 0; x < w / 2; x++) {
        int32_t red = (r0[x * 2] + r0[x * 2 + 1] + r1[x * 2] + r1[x * 2 + 1]) >> 1;
        int32_t green = (g0[x * 2] + g0[x * 2 + 1] + g1[x * 2] + g1[x * 2 + 1]) >> 1;
        int32_t blue = (b0[x * 2] + b0[x * 2 + 1] + b1[x * 2] + b1[x * 2 + 1]) >> 1;
        chroma[x * 2] = (uint8_t)((-1649 * red - 5547 * green + 7196 * blue + (128 << 23) + (1 << 22)) >> 23);
        chroma[x * 2 + 1] = (uint8_t)((7196 * red - 6536 * green - 660 * blue + (128 << 23) + (1 << 22)) >> 23);
      }
    }
  }
}

// How much each input row (or column) adds to each output one, in 256ths.
static struct span *spans(int in, int out, uint16_t **weights) {
  struct span *list = must(calloc((size_t)out, sizeof *list));
  uint16_t *next = *weights = must(calloc((size_t)in + (size_t)out * 2, sizeof **weights));
  for (int i = 0; i < out; i++) {
    double start = (double)i * in / out, end = (double)(i + 1) * in / out;
    int first = (int)(start + 1e-9), last = (int)(end - 1e-9);
    if (last >= in) last = in - 1;
    list[i] = (struct span){.first = first, .count = last - first + 1, .weights = next};
    double done = 0;
    int given = 0;
    for (int j = first; j <= last; j++) {
      double low = j > start ? j : start, high = j + 1 < end ? j + 1 : end;
      done += (high - low) / (end - start);
      int upto = j == last ? 256 : (int)(done * 256 + 0.5);
      *next++ = (uint16_t)(upto - given);
      given = upto;
    }
  }
  return list;
}

struct scaler *scaler_new(const struct layout *layout, int width, int height) {
  struct scaler *s = must(calloc(1, sizeof *s));
  s->in = *layout;
  s->width = width;
  s->height = height;
  s->bytes = layout->pixels == PIXELS_BGR24 || layout->pixels == PIXELS_RGB24 ? 3 : 4;
  s->rotated = layout->transform != 0;
  bool sideways = layout->transform & 1;
  s->up_width = sideways ? layout->height : layout->width;
  s->up_height = sideways ? layout->width : layout->height;
  uint16_t *rows;
  s->columns = spans(s->up_width, width, &s->weights);
  s->rows = spans(s->up_height, height, &rows);
  if (s->rotated)
    for (int i = 0; i < 2; i++) s->upright[i] = must(malloc((size_t)s->up_width * s->up_height * s->bytes));
  return s;
}

void scaler_free(struct scaler *s) {
  if (!s) return;
  free((void *)s->rows[0].weights);
  free(s->weights);
  free(s->columns);
  free(s->rows);
  free(s->upright[0]);
  free(s->upright[1]);
  free(s);
}

bool scaler_run(struct scaler *s, const uint8_t *now, const uint8_t *before, uint8_t *nv12) {
  s->now = now;
  s->before = before;
  s->now_stride = s->in.stride;
  if (s->in.y_invert) {
    size_t last = (size_t)(s->in.height - 1) * s->in.stride;
    s->now += last;
    if (before) s->before += last;
    s->now_stride = -s->in.stride;
  }
  if (s->rotated) {
    in_strips(s, turn_strip, s->up_height);
    s->now = s->upright[!s->current];
    s->before = before ? s->upright[s->current] : NULL;
    s->now_stride = s->up_width * s->bytes;
    s->current = !s->current;
  }
  s->nv12 = nv12;
  atomic_store(&s->changed, 0);
  in_strips(s, convert_strip, s->height);
  return atomic_load(&s->changed);
}

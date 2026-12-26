// Standalone macOS native-messaging relay. No app-control privileges, no
// Electron RunAsNode, no external runtime. stdout contains framed JSON only.
#include <errno.h>
#include <pthread.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static int connection;

static int read_all(int fd, void *buffer, size_t size) {
  char *cursor = buffer;
  while (size) {
    ssize_t count = read(fd, cursor, size);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return 0;
    cursor += count;
    size -= (size_t)count;
  }
  return 1;
}

static int write_all(int fd, const void *buffer, size_t size) {
  const char *cursor = buffer;
  while (size) {
    ssize_t count = write(fd, cursor, size);
    if (count < 0 && errno == EINTR) continue;
    if (count <= 0) return 0;
    cursor += count;
    size -= (size_t)count;
  }
  return 1;
}

static void *from_browser(void *unused) {
  (void)unused;
  char *message = NULL;
  size_t capacity = 0;
  for (;;) {
    uint32_t size;
    if (!read_all(STDIN_FILENO, &size, sizeof(size))) break;
    if (size > 64 * 1024 * 1024) break;
    size_t needed = (size_t)size + 1;
    if (needed > capacity) {
      char *grown = realloc(message, needed);
      if (!grown) break;
      message = grown;
      capacity = needed;
    }
    if (!read_all(STDIN_FILENO, message, size)) break;
    for (uint32_t at = 0; at < size; at++) if (message[at] == '\r' || message[at] == '\n') message[at] = ' ';
    message[size] = '\n';
    int sent = write_all(connection, message, needed);
    if (!sent) break;
    // Shrink back after unusually large frames (e.g. multi-MB screenshots) so idle RSS stays small.
    if (capacity > 256 * 1024) {
      free(message);
      message = NULL;
      capacity = 0;
    }
  }
  free(message);
  shutdown(connection, SHUT_RDWR);
  return NULL;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  connection = socket(AF_UNIX, SOCK_STREAM, 0);
  if (connection < 0) return 1;
  struct sockaddr_un address = {0};
  address.sun_family = AF_UNIX;
  snprintf(address.sun_path, sizeof(address.sun_path), "/tmp/klein-%u/klein/browser.sock", (unsigned)getuid());
  // An isolated endpoint for integration tests; Chrome's origin arguments
  // never match this option. Production launchers use the per-user default.
  if (argc == 3 && strcmp(argv[1], "--socket") == 0) {
    if (strlen(argv[2]) >= sizeof(address.sun_path)) return 1;
    strcpy(address.sun_path, argv[2]);
  }
  if (connect(connection, (struct sockaddr *)&address, sizeof(address)) < 0) {
    const char message[] = "{\"type\":\"unavailable\",\"message\":\"Klein is not running.\"}";
    uint32_t size = sizeof(message) - 1;
    write_all(STDOUT_FILENO, &size, sizeof(size));
    write_all(STDOUT_FILENO, message, size);
    close(connection);
    return 0;
  }
  pthread_t input;
  if (pthread_create(&input, NULL, from_browser, NULL) != 0) return 1;
  // A bounded line buffer: Chrome accepts at most 1 MiB per host message.
  char *line = malloc(1024 * 1024);
  if (!line) return 1;
  uint32_t used = 0;
  char chunk[65536];
  ssize_t count;
  while ((count = read(connection, chunk, sizeof(chunk))) != 0) {
    if (count < 0) { if (errno == EINTR) continue; break; }
    const char *cursor = chunk;
    size_t remaining = (size_t)count;
    while (remaining > 0) {
      const char *nl = memchr(cursor, '\n', remaining);
      size_t seg = nl ? (size_t)(nl - cursor) : remaining;
      if (used + seg > 1024 * 1024) goto done;
      if (seg > 0) {
        memcpy(line + used, cursor, seg);
        used += (uint32_t)seg;
      }
      if (nl) {
        if (used && (!write_all(STDOUT_FILENO, &used, sizeof(used)) || !write_all(STDOUT_FILENO, line, used))) goto done;
        used = 0;
        cursor = nl + 1;
        remaining -= seg + 1;
      } else {
        remaining = 0;
      }
    }
  }
done:
  free(line);
  shutdown(connection, SHUT_RDWR);
  close(connection);
  // Process exit releases the input thread, even when stdin is still open.
  return 0;
}

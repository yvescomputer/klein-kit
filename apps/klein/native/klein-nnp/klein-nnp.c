// klein-nnp: runs a command with no_new_privs set.
//
//   klein-nnp COMMAND [ARGS...]
//
// Klein starts each agent desktop's nested Hyprland through this (or through
// util-linux's `setpriv --no-new-privs`, which it prefers when installed).
// no_new_privs is inherited by every process started in the desktop and can
// never be cleared, so setuid and file-capability binaries there never gain
// privileges: pkexec, sudo and su fail at once instead of asking the user's
// polkit agent, which would show its password dialog focused on the user's
// screen.

#include <stdio.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: klein-nnp COMMAND [ARGS...]\n");
    return 2;
  }
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
    perror("klein-nnp: prctl(PR_SET_NO_NEW_PRIVS)");
    return 126;
  }
  execvp(argv[1], argv + 1);
  fprintf(stderr, "klein-nnp: cannot run %s: ", argv[1]);
  perror(NULL);
  return 127;
}

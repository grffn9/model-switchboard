// The program of the app in Applications. It only runs open.sh from the app's Resources, which the
// install step writes. macOS takes an app whose program is a script for an Intel one, and on Apple
// silicon asks to install Rosetta before opening it. So this is compiled, for both chips.

#include <libgen.h>
#include <limits.h>
#include <mach-o/dyld.h>
#include <stdint.h>
#include <stdio.h>
#include <unistd.h>

int main(void) {
  char self[PATH_MAX];
  char script[PATH_MAX + 32];
  uint32_t size = sizeof self;
  if (_NSGetExecutablePath(self, &size) != 0) return 1;
  snprintf(script, sizeof script, "%s/../Resources/open.sh", dirname(self));
  execl("/bin/sh", "sh", script, (char *)NULL);
  perror("sh");
  return 1;
}

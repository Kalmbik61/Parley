// Прототип помощника хоста (12.0): члены песочницы запуска.
//   sbcheck <run-service> <state-file> pid...   — по каждому pid: признаки и итог
//   sbcheck --scan <run-service>                — все процессы пользователя — члены песочницы запуска
// Член = sandboxed == 1 И mach-lookup метки запуска разрешён И mach-lookup LaunchServices запрещён.
// Метка — несуществующее mach-имя dev.parley.own.<id>, разрешённое только профилем этого запуска. Отрицательная
// проверка отсекает «широкие» чужие песочницы (allow default …), которым разрешено всё.
// Запись в STATE как признак не годится: её разрешают и чужие песочницы (Codex workspace-write той же папки),
// и sandbox_check с фильтром пути отвечает верно только для существующего файла.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <libproc.h>

enum { FILTER_NONE = 0, FILTER_PATH = 1, FILTER_GLOBAL_NAME = 2 };
extern const int SANDBOX_CHECK_NO_REPORT;                       // libsystem_sandbox
int sandbox_check(pid_t pid, const char *operation, int type, ...);
#define NEGATIVE "com.apple.coreservices.launchservicesd"

static int member_of(pid_t pid, const char *run) {
  return sandbox_check(pid, NULL, FILTER_NONE) == 1
    && sandbox_check(pid, "mach-lookup", FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, run) == 0
    && sandbox_check(pid, "mach-lookup", FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, NEGATIVE) != 0;
}
static long start_of(pid_t pid, char *name, size_t len) {
  struct proc_bsdinfo info;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) return 0;
  strlcpy(name, info.pbi_name, len); return (long)info.pbi_start_tvsec;
}
int main(int argc, char **argv) {
  char name[64];
  if (argc == 3 && strcmp(argv[1], "--scan") == 0) {
    int n = proc_listallpids(NULL, 0); pid_t *pids = calloc((size_t)n + 64, sizeof(pid_t));
    n = proc_listallpids(pids, (int)(((size_t)n + 64) * sizeof(pid_t)));
    int found = 0;
    for (int i = 0; i < n; i++) if (pids[i] > 0 && member_of(pids[i], argv[2])) {
      strcpy(name, "?"); long start = start_of(pids[i], name, sizeof name);
      printf("member pid=%d name=%s start=%ld\n", pids[i], name, start); found++;
    }
    fprintf(stderr, "scan: %d pids, members=%d\n", n, found);
    return 0;
  }
  if (argc < 4) { fprintf(stderr, "usage: sbcheck <run-service> <state-file> pid... | sbcheck --scan <run-service>\n"); return 2; }
  for (int i = 3; i < argc; i++) {
    pid_t pid = (pid_t)atoi(argv[i]); strcpy(name, "?"); start_of(pid, name, sizeof name);
    printf("pid=%d name=%s sandboxed=%d state_write_denied=%d run_denied=%d launchservices_denied=%d member=%d\n", pid, name,
      sandbox_check(pid, NULL, FILTER_NONE),
      sandbox_check(pid, "file-write-data", FILTER_PATH | SANDBOX_CHECK_NO_REPORT, argv[2]),
      sandbox_check(pid, "mach-lookup", FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, argv[1]),
      sandbox_check(pid, "mach-lookup", FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, NEGATIVE),
      member_of(pid, argv[1]));
  }
  return 0;
}

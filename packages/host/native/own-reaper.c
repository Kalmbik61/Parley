// Помощник хоста: добивает процессы общей песочницы запуска `own` после остановки (Р9 спеки
// docs/specs/2026-12-11-own-sandbox-design.md, задачи 12.6 и 12.6b; прототип docs/audits/2026-12-11/own-sandbox-12.0/sbcheck.c).
//
//   parley-own-reaper <run-service>
//
// Член песочницы запуска — процесс этого пользователя, у которого sandbox_check(pid, NULL) = 1, mach-lookup метки
// запуска (несуществующее имя dev.parley.own.<id>, разрешённое только профилем этого запуска) разрешён, а mach-lookup
// LaunchServices запрещён: так отсекаются чужие «широкие» песочницы (allow default …), которым разрешено всё.
//
// «Заморозить, потом убить» (12.6b): цепочка fork, где каждое поколение живёт сотни микросекунд, уходит от «найти, потом
// убить» — к SIGKILL найденный pid уже мёртв, а потомок ещё не найден. Поэтому член сразу получает SIGSTOP: остановленный
// процесс не делает fork и не умирает сам. После SIGSTOP членство и время старта проверяются ещё раз; не совпало — pid за
// это время достался другому процессу, и тот получает SIGCONT (откат). Проходы идут подряд, пока находятся новые
// незамороженные члены; перебор — в порядке ядра, новые процессы первыми (у цепочки они самые свежие). Когда все
// замороженные действительно остановлены (SSTOP: fork, начатый до сигнала, к этому времени завершён) и следующий за этим
// проход новых членов не нашёл, все замороженные получают SIGKILL — перед ним снова сверяются время старта и членство.
// Затем всё повторяется, пока членов нет, но не дольше DEADLINE_MS. Любая ошибка проверки считается «не член»: помощник
// может не добить свой процесс, но не убьёт чужой.
//
// Заморозка не держится, если остановленного будят: SIGCONT соседа (профиль его запрещает — первая линия), сам процесс
// (SIGCONT себе из своих нитей профилем не закрыть) или ядро, когда группа остановленного процесса осиротела (тоже не
// закрыть). Поэтому член, не остановившийся за RESIST_MS после SIGSTOP, получает SIGKILL сразу, а всех вместе ждём не
// дольше FREEZE_MS с прошлого SIGKILL: дальше SIGKILL получают все замороженные, как бы они ни были — он действует и на
// работающий процесс, а кто успел сделать fork, попадёт в следующий проход. Член, который не даёт себя остановить и
// каждый раз успевает fork до SIGKILL, может дожить до срока: тогда код 1, и запуск проваливается без захвата (Р9).
//
// Вывод — одна строка `killed=<n> left=<m> passes=<p>`. Код выхода: 0 — членов не осталось; 1 — остались к сроку
// (остановленными, если их никто не будит); 2 — неверные аргументы; 3 — не удалось перечислить процессы.
//
// С -DOWN_REAPER_FAKE собирается тестовый вариант: процессы берутся из таблицы (файл в OWN_REAPER_FAKE_TABLE), сигналы
// никому не посылаются, срок — OWN_REAPER_FAKE_DEADLINE_MS. Логика проходов при этом та же самая.

#include <errno.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/time.h>
#include <sys/types.h>
#include <unistd.h>

#define DEADLINE_MS 5000
#define FREEZE_PART 20          // FREEZE_MS = DEADLINE_MS / FREEZE_PART = 250
#define RESIST_PART 500         // RESIST_MS = DEADLINE_MS / RESIST_PART = 10
#define SETTLE_PAUSE_US 1000
#define RUN_PREFIX "dev.parley.own."
#define RUN_ID_MAX 64

static uint64_t now_us(void) {
  struct timeval tv;
  gettimeofday(&tv, NULL);
  return (uint64_t)tv.tv_sec * 1000000u + (uint64_t)tv.tv_usec;
}

// --- источник процессов: list_pids, observe, member, send_signal ---

#ifndef OWN_REAPER_FAKE

#include <libproc.h>
#include <sys/proc.h>

enum { SANDBOX_FILTER_NONE = 0, SANDBOX_FILTER_GLOBAL_NAME = 2 };
extern const int SANDBOX_CHECK_NO_REPORT;                       // libsystem_sandbox
int sandbox_check(pid_t pid, const char *operation, int type, ...);
#define NEGATIVE_SERVICE "com.apple.coreservices.launchservicesd"

static int setup(void) { return 0; }
static void teardown(void) {}
static uint64_t deadline_ms(void) { return DEADLINE_MS; }

// Все pid системы, новые первыми (порядок ядра: новый процесс встаёт в голову списка); *out освобождает вызывающий.
// -1 — сбой.
static int list_pids(pid_t **out) {
  int n = proc_listallpids(NULL, 0);
  if (n <= 0) return -1;
  size_t cap = (size_t)n + 256;
  pid_t *pids = calloc(cap, sizeof(pid_t));
  if (pids == NULL) return -1;
  n = proc_listallpids(pids, (int)(cap * sizeof(pid_t)));
  if (n < 0) { free(pids); return -1; }
  *out = pids;
  return n;
}

// 1 — живой (не зомби) процесс этого пользователя, *start — время старта в микросекундах, *stopped — остановлен; 0 — пропустить.
static int observe(pid_t pid, uint64_t *start, int *stopped) {
  struct proc_bsdinfo info;
  if (proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sizeof info) != (int)sizeof info) return 0;
  if (info.pbi_uid != getuid() || info.pbi_status == SZOMB) return 0;
  *start = (uint64_t)info.pbi_start_tvsec * 1000000u + (uint64_t)info.pbi_start_tvusec;
  *stopped = info.pbi_status == SSTOP;
  return 1;
}

static int member(pid_t pid, const char *run) {
  return sandbox_check(pid, NULL, SANDBOX_FILTER_NONE) == 1
    && sandbox_check(pid, "mach-lookup", SANDBOX_FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, run) == 0
    && sandbox_check(pid, "mach-lookup", SANDBOX_FILTER_GLOBAL_NAME | SANDBOX_CHECK_NO_REPORT, NEGATIVE_SERVICE) == 1;
}

// 1 — сигнал доставлен.
static int send_signal(pid_t pid, int sig) { return kill(pid, sig) == 0; }

#else // OWN_REAPER_FAKE

// Таблица: строка на процесс — `pid start label flip next_start next_label immortal parent born stop_lag [waker]`;
// label `-` — вне песочницы.
// - flip: после flip-го обращения к процессу (observe или member) он заменяется другим с тем же pid (next_start,
//   next_label) — так переиспользование pid подставляется в нужный момент. 0 — замены нет.
// - immortal = 1: SIGKILL не убивает.
// - parent = 0: процесс есть с начала. Иначе он — потомок процесса parent (fork): born > 0 — рождается на born-м переборе
//   (вызов list_pids), если родитель к этому времени жив и не остановлен, и родитель тогда же выходит (цепочка fork);
//   born = -1 — fork уже идёт: потомок рождается в тот миг, когда SIGSTOP родителя вступает в силу.
// - stop_lag: через сколько обращений после SIGSTOP процесс действительно остановлен (SSTOP).
// - waker = 1: пока работает, будит (SIGCONT) остановленных своей метки — на каждом переборе; waker = 2: будит сам себя
//   (SIGCONT себе из своих нитей) — SIGSTOP на него не действует.
struct fake {
  pid_t pid; uint64_t start; char label[96]; int flip; uint64_t next_start; char next_label[96]; int immortal;
  pid_t parent; int born; int stop_lag; int waker;
  int alive; int seen; int stop_pending; int stopped;
};
#define FAKE_MAX 64
static struct fake fakes[FAKE_MAX];
static int fake_count;
static int fake_ticks;

static int setup(void) {
  const char *file = getenv("OWN_REAPER_FAKE_TABLE");
  FILE *in = file == NULL ? NULL : fopen(file, "r");
  if (in == NULL) return -1;
  struct fake f;
  memset(&f, 0, sizeof f);
  unsigned long long start, next;
  int parent;
  char line[512];
  while (fake_count < FAKE_MAX && fgets(line, sizeof line, in) != NULL
    && sscanf(line, "%d %llu %95s %d %llu %95s %d %d %d %d %d", &f.pid, &start, f.label, &f.flip, &next,
      f.next_label, &f.immortal, &parent, &f.born, &f.stop_lag, &f.waker) >= 10) {
    f.start = start; f.next_start = next; f.parent = parent;
    f.alive = parent == 0;
    fakes[fake_count++] = f;
    memset(&f, 0, sizeof f);
  }
  fclose(in);
  return 0;
}

static uint64_t deadline_ms(void) {
  const char *value = getenv("OWN_REAPER_FAKE_DEADLINE_MS");
  return value == NULL ? DEADLINE_MS : (uint64_t)strtoull(value, NULL, 10);
}

// Итог для теста: кто жив и кто остался остановленным.
static void teardown(void) {
  for (int i = 0; i < fake_count; i++) {
    if (fakes[i].alive) fprintf(stderr, "fake-left pid=%d start=%llu label=%s stopped=%d\n", (int)fakes[i].pid,
      (unsigned long long)fakes[i].start, fakes[i].label, fakes[i].stopped || fakes[i].stop_pending);
  }
}

static struct fake *find(pid_t pid) {
  for (int i = 0; i < fake_count; i++) if (fakes[i].pid == pid && fakes[i].alive) return &fakes[i];
  return NULL;
}

// Рождение потомков: born > 0 — на перебор tick, если родитель жив и не остановлен (родитель выходит); born = -1 — когда
// остановка родителя вступает в силу.
static void births(struct fake *parent, int on_stop) {
  for (int i = 0; i < fake_count; i++) {
    struct fake *c = &fakes[i];
    if (c->alive || c->parent != parent->pid) continue;
    if (on_stop ? c->born == -1 : (c->born == fake_ticks && !parent->stopped && !parent->stop_pending)) {
      c->alive = 1;
      if (!on_stop) parent->alive = 0;
    }
  }
}

// Каждый работающий waker будит остановленных своей метки. Кто разбужен в этом же переборе, тоже будит.
static void wakes(void) {
  for (int i = 0; i < fake_count; i++) {
    if (fakes[i].waker != 1 || !fakes[i].alive || fakes[i].stopped) continue;
    for (int j = 0; j < fake_count; j++) {
      if (j == i || !fakes[j].alive || strcmp(fakes[j].label, fakes[i].label) != 0) continue;
      fakes[j].stop_pending = 0;
      fakes[j].stopped = 0;
    }
  }
}

// Обращение к процессу: после flip-го он сменяется другим с тем же pid; остановка вступает в силу через stop_lag.
static void touch(struct fake *f) {
  if (f->flip > 0 && ++f->seen == f->flip) {
    f->start = f->next_start;
    strcpy(f->label, f->next_label);
    f->flip = 0;
    f->stop_pending = 0;
    f->stopped = 0;
  }
  if (f->stop_pending && f->stop_lag-- <= 0) {
    f->stop_pending = 0;
    f->stopped = 1;
    births(f, 1);
  }
}

static int list_pids(pid_t **out) {
  fake_ticks++;
  for (int i = 0; i < fake_count; i++) if (fakes[i].alive) births(&fakes[i], 0);
  wakes();
  pid_t *pids = calloc(FAKE_MAX, sizeof(pid_t));
  if (pids == NULL) return -1;
  int n = 0;
  // Как у ядра: новые (ниже в таблице) первыми.
  for (int i = fake_count - 1; i >= 0; i--) if (fakes[i].alive) pids[n++] = fakes[i].pid;
  *out = pids;
  return n;
}

static int observe(pid_t pid, uint64_t *start, int *stopped) {
  struct fake *f = find(pid);
  if (f == NULL) return 0;
  touch(f);
  *start = f->start;
  *stopped = f->stopped;
  return 1;
}

static int member(pid_t pid, const char *run) {
  struct fake *f = find(pid);
  if (f == NULL) return 0;
  int yes = strcmp(f->label, run) == 0;
  touch(f);
  return yes;
}

static int send_signal(pid_t pid, int sig) {
  struct fake *f = find(pid);
  if (f == NULL) return 0;
  const char *name = sig == SIGKILL ? "kill" : sig == SIGSTOP ? "stop" : "cont";
  fprintf(stderr, "fake-%s pid=%d start=%llu label=%s\n", name, (int)pid, (unsigned long long)f->start, f->label);
  // fork, начатый до SIGKILL, всё равно завершается: потомок «в полёте» рождается.
  if (sig == SIGKILL && !f->stopped) births(f, 1);
  if (sig == SIGKILL && !f->immortal) f->alive = 0;
  if (sig == SIGSTOP && !f->stopped && f->waker != 2) f->stop_pending = 1;
  if (sig == SIGCONT) { f->stop_pending = 0; f->stopped = 0; }
  return 1;
}

#endif // OWN_REAPER_FAKE

// --- логика проходов ---

// Формат метки — как в core (`ownSandboxRunService`): dev.parley.own.<id>, id — [A-Za-z0-9][A-Za-z0-9_-]{0,63}.
static int valid_run(const char *run) {
  size_t prefix = strlen(RUN_PREFIX);
  if (strncmp(run, RUN_PREFIX, prefix) != 0) return 0;
  const char *id = run + prefix;
  size_t len = strlen(id);
  if (len == 0 || len > RUN_ID_MAX) return 0;
  for (size_t i = 0; i < len; i++) {
    char c = id[i];
    int alnum = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9');
    if (!alnum && (i == 0 || (c != '_' && c != '-'))) return 0;
  }
  return 1;
}

// Замороженный член: pid и время старта (вместе — один процесс), когда получил SIGSTOP, получил ли SIGKILL.
struct held { pid_t pid; uint64_t start; uint64_t since; int killed; };
static struct held *held;
static int held_count, held_cap;
static int killed_count;

static int is_held(pid_t pid, uint64_t start) {
  for (int i = 0; i < held_count; i++) if (held[i].pid == pid && held[i].start == start) return 1;
  return 0;
}

static int hold(pid_t pid, uint64_t start) {
  if (held_count == held_cap) {
    int cap = held_cap == 0 ? 16 : held_cap * 2;
    struct held *grown = realloc(held, (size_t)cap * sizeof(struct held));
    if (grown == NULL) return -1;
    held = grown;
    held_cap = cap;
  }
  held[held_count].pid = pid;
  held[held_count].start = start;
  held[held_count].since = now_us();
  held[held_count].killed = 0;
  held_count++;
  return 0;
}

// Тот же процесс (время старта) и всё ещё член песочницы запуска.
static int same_member(pid_t pid, uint64_t start, const char *run, int *stopped) {
  uint64_t before, after;
  int ignored;
  return observe(pid, &before, stopped) && before == start && member(pid, run) && observe(pid, &after, &ignored) && after == start;
}

// Один проход: новые члены — SIGSTOP и сверка, не совпало — SIGCONT. *fresh — сколько заморожено сейчас, *members —
// сколько живых членов видно (с уже замороженными). -1 — не удалось перечислить процессы или нет памяти.
static int pass(const char *run, int *fresh, int *members) {
  pid_t *pids = NULL;
  int n = list_pids(&pids);
  if (n < 0) return -1;
  pid_t self = getpid();
  *fresh = 0;
  *members = 0;
  for (int i = 0; i < n; i++) {
    pid_t pid = pids[i];
    uint64_t start;
    int stopped;
    if (pid <= 1 || pid == self || !observe(pid, &start, &stopped)) continue;
    if (is_held(pid, start)) { (*members)++; continue; }
    if (!member(pid, run)) continue;
    // Сразу: каждая микросекунда до сигнала — шанс сделать fork и выйти.
    if (!send_signal(pid, SIGSTOP)) continue;
    if (same_member(pid, start, run, &stopped)) {
      if (hold(pid, start) != 0) { free(pids); return -1; }
      (*fresh)++;
      (*members)++;
      continue;
    }
    // pid достался другому процессу между проверкой и сигналом: откат. Ушёл совсем — сигналить некому.
    uint64_t now;
    if (observe(pid, &now, &stopped)) send_signal(pid, SIGCONT);
  }
  free(pids);
  return 0;
}

// Убрать из замороженных умерших и pid, сменивших владельца. 1 — все оставшиеся действительно остановлены.
static int settle(void) {
  int all = 1, kept = 0;
  for (int i = 0; i < held_count; i++) {
    uint64_t start;
    int stopped;
    if (!observe(held[i].pid, &start, &stopped) || start != held[i].start) continue;
    if (!stopped) all = 0;
    held[kept++] = held[i];
  }
  held_count = kept;
  return all;
}

// SIGKILL всем замороженным, кто по-прежнему тот же процесс и член; повторный SIGKILL умирающему безвреден, не считается.
static void kill_held(const char *run) {
  for (int i = 0; i < held_count; i++) {
    int stopped;
    if (!same_member(held[i].pid, held[i].start, run, &stopped)) continue;
    if (!send_signal(held[i].pid, SIGKILL)) continue;
    if (!held[i].killed) { held[i].killed = 1; killed_count++; }
  }
}

// Член, которого SIGSTOP не остановил за resist микросекунд: его будит он сам (SIGCONT себе профиль не запрещает) или
// ядро. Ждать заморозки дальше бесполезно — пока ждём, он может делать fork. SIGKILL сразу, после той же сверки, что у
// kill_held; кто успел сделать fork, попадёт в следующий проход. Послушных это не касается: к этому времени они стоят.
static void kill_resistant(const char *run, uint64_t resist) {
  uint64_t now = now_us();
  for (int i = 0; i < held_count; i++) {
    int stopped;
    if (held[i].killed || now - held[i].since < resist) continue;
    if (!same_member(held[i].pid, held[i].start, run, &stopped) || stopped) continue;
    if (send_signal(held[i].pid, SIGKILL)) { held[i].killed = 1; killed_count++; }
  }
}

int main(int argc, char **argv) {
  if (argc != 2 || !valid_run(argv[1])) {
    fprintf(stderr, "usage: parley-own-reaper dev.parley.own.<id>\n");
    return 2;
  }
  const char *run = argv[1];
  if (setup() != 0) { fprintf(stderr, "parley-own-reaper: setup failed\n"); return 3; }

  uint64_t deadline = now_us() + deadline_ms() * 1000u;
  uint64_t freeze = deadline_ms() * 1000u / FREEZE_PART, freeze_end = now_us() + freeze;
  uint64_t resist = deadline_ms() * 1000u / RESIST_PART;
  int passes = 0, left = 0;
  for (;;) {
    // Остановка, начатая до этого прохода, уже вступила в силу: fork, который шёл в тот миг, завершён — потомок в списке.
    int settled = settle();
    kill_resistant(run, resist);
    int fresh = 0;
    if (pass(run, &fresh, &left) != 0) { fprintf(stderr, "parley-own-reaper: cannot list processes\n"); return 3; }
    passes++;
    if (left == 0) break;
    if (now_us() >= deadline) break;
    if (now_us() < freeze_end) {
      if (fresh > 0) continue;
      if (!settled) { usleep(SETTLE_PAUSE_US); continue; }
    }
    kill_held(run);
    usleep(SETTLE_PAUSE_US);
    freeze_end = now_us() + freeze;
  }
  teardown();
  free(held);
  printf("killed=%d left=%d passes=%d\n", killed_count, left, passes);
  return left == 0 ? 0 : 1;
}

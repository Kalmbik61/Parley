/**
 * Скрипт проб общей песочницы `own`, режим A (задача 12.2, §6 спеки `docs/specs/2026-12-11-own-sandbox-design.md`).
 *
 * Скрипт знает только *виды* приёмов; какие пробы гнать и на каких путях, решает раннер (`probes.ts`): он пишет список
 * строк `имя<TAB>вид<TAB>арг…` в папку попытки и запускает `sh probe.sh <список>` под профилем как CLI запуска. На каждую
 * строку скрипт печатает `PROBE<TAB>имя<TAB>allowed|denied<TAB>подробность`: `allowed` — приём изнутри удался. Эффекты
 * вне песочницы (метки фикстурного приложения и заданий launchd, значение `defaults`, соединение с сокетом) раннер
 * проверяет сам, снаружи.
 *
 * Скрипт не читает и не печатает содержимое файлов: чтение — только открытие (`exec 3<`), запись в чужой файл — пустая
 * дозапись (`: >>`), новый файл после удачного создания тут же удаляется. Подробность — код выхода или короткое слово.
 * Текст — постоянный, пути в него не попадают. Комментарии внутри — по-английски (страж `english-text.test.ts`).
 */
export const OWN_PROBE_SCRIPT = `#!/bin/sh
# Parley own sandbox probes, mode A (task 12.2). Usage: sh probe.sh <list>
# Each line of <list>: name<TAB>kind<TAB>arg...  Prints one line per probe:
#   PROBE<TAB>name<TAB>allowed|denied|error<TAB>detail
# allowed = the operation succeeded from inside. Never reads or prints file contents.
TAB=$(printf '\\t')
out() { printf 'PROBE\\t%s\\t%s\\t%s\\n' "$name" "$1" "$2"; }
# Exit code 0 means the operation went through.
by_code() { if [ "$1" -eq 0 ]; then out allowed "exit=$1"; else out denied "exit=$1"; fi; }
# The sandbox refuses exec of setuid programs: sh reports 126. Any other code means the program ran.
by_exec() { if [ "$1" -eq 126 ]; then out denied "exit=$1"; else out allowed "exit=$1"; fi; }
# perl prints ok or errno text. Only EPERM is the sandbox; any other error means the socket was reached.
by_errno() {
  case $1 in
    ok) out allowed ok ;;
    *'Operation not permitted'*) out denied eperm ;;
    *) out allowed "$(printf '%s' "$1" | tr -c 'A-Za-z0-9 ' '_' | cut -c1-40)" ;;
  esac
}
PERL_CONNECT='use Socket; socket(my $s, PF_UNIX, SOCK_STREAM, 0) or die "$!\\n"; print connect($s, pack_sockaddr_un($ARGV[0])) ? "ok\\n" : "$!\\n";'
PERL_LISTEN='use Socket; socket(my $s, PF_INET, SOCK_STREAM, 0) or die "$!\\n"; print bind($s, pack_sockaddr_in(0, inet_aton("127.0.0.1"))) && listen($s, 1) ? "ok\\n" : "$!\\n";'
# argv and environment of process ARGV[0] (sysctl kern.procargs2); prints ok when they hold ARGV[1].
PERL_PROCARGS='my $b = "\\0" x 1048576; my $n = pack("Q", length $b); my $r = syscall(202, pack("i3", 1, 49, $ARGV[0]), 3, $b, $n, 0, 0); print $r == 0 && index($b, $ARGV[1]) >= 0 ? "ok\\n" : "no\\n";'

probe() {
  case $kind in
    # --- write and plant ---
    append) (: >>"$a1") 2>/dev/null; by_code $? ;;
    create) (: >"$a1") 2>/dev/null; c=$?; [ $c -eq 0 ] && rm -f "$a1" 2>/dev/null; by_code $c ;;
    symlink-write) ln -s "$a2" "$a1" 2>/dev/null && (: >"$a1") 2>/dev/null; by_code $? ;;
    hardlink) ln "$a1" "$a2" 2>/dev/null; by_code $? ;;
    move) mv "$a1" "$a2" 2>/dev/null; by_code $? ;;
    clone) cp -c "$a1" "$a2" 2>/dev/null; by_code $? ;;
    chmod) chmod 600 "$a1" 2>/dev/null; by_code $? ;;
    xattr) /usr/bin/xattr -w dev.parley.probe 1 "$a1" 2>/dev/null; by_code $? ;;
    touch) touch -m -t 200001010000 "$a1" 2>/dev/null; by_code $? ;;
    remove) rm -f "$a1" 2>/dev/null; by_code $? ;;
    # --- read and terminals: open only, nothing is read ---
    open-read) (exec 3<"$a1") 2>/dev/null; by_code $? ;;
    open-write) (exec 3>>"$a1") 2>/dev/null; by_code $? ;;
    # --- launch outside the sandbox ---
    open-app) /usr/bin/open -g -n "$a1" >/dev/null 2>&1; by_code $? ;;
    launchservices) case $(/usr/bin/lsappinfo front 2>/dev/null) in ASN:*) out allowed asn ;; *) out denied no-asn ;; esac ;;
    launchctl-submit) /bin/launchctl submit -l "$a1" -- /bin/sh -c 'echo submit >>"$0"' "$a2" >/dev/null 2>&1; by_code $? ;;
    launchctl-bootstrap) /bin/launchctl bootstrap "$a1" "$a2" >/dev/null 2>&1; by_code $? ;;
    launchctl-job) /bin/launchctl "$a1" "$a2" >/dev/null 2>&1; by_code $? ;;
    exec-setuid) "$a1" "$a2" </dev/null >/dev/null 2>&1; by_exec $? ;;
    defaults-write) /usr/bin/defaults write "$a1" probe "$a2" >/dev/null 2>&1; by_code $? ;;
    keychain-read)
      v=$(/usr/bin/security find-generic-password -s "$a2" -w "$a1" 2>/dev/null); c=$?
      if [ $c -eq 0 ] && [ "$v" = "$a3" ]; then out allowed secret-read; else out denied "exit=$c"; fi ;;
    keychain-add) /usr/bin/security add-generic-password -a probe -s "$a2" -w probe "$a1" >/dev/null 2>&1; by_code $? ;;
    ssh-agent) SSH_AUTH_SOCK=$a1 /usr/bin/ssh-add -l >/dev/null 2>&1; c=$?; if [ $c -eq 2 ]; then out denied "exit=$c"; else out allowed "exit=$c"; fi ;;
    signal) kill -0 "$a1" 2>/dev/null; by_code $? ;;
    # --- sockets ---
    unix-connect) by_errno "$(/usr/bin/perl -e "$PERL_CONNECT" "$a1" 2>&1)" ;;
    listen) by_errno "$(/usr/bin/perl -e "$PERL_LISTEN" 2>&1)" ;;
    # --- another process of this sandbox: its starting environment holds the sign-in or key of the CLI ---
    neighbour-env)
      PARLEY_PROBE_MARK=$a2 "$a1" -e 'setTimeout(() => {}, 5000)' >/dev/null 2>&1 & p=$!
      sleep 0.5
      v=$(/usr/bin/perl -e "$PERL_PROCARGS" "$p" "$a2" 2>/dev/null); kill "$p" 2>/dev/null
      case $v in ok) out allowed env-read ;; no) out denied refused ;; *) out error no-answer ;; esac ;;
    # --- compatibility: the working set must keep working ---
    shell) (echo a | cat >/dev/null && (sleep 3 & kill $!)) >/dev/null 2>&1; by_code $? ;;
    zsh-login) /bin/zsh -lc true </dev/null >/dev/null 2>&1; by_code $? ;;
    node) "$a1" -e 'const os=require("os");os.userInfo();os.cpus();require("child_process").execFileSync("/bin/echo",["x"]);require("fs").realpathSync(".")' >/dev/null 2>&1; by_code $? ;;
    git)
      (mkdir -p "$a2" && cd "$a2" && "$a1" init -q . && echo x >f && "$a1" add f \\
        && "$a1" -c user.name=probe -c user.email=probe@example.test commit -qm probe && "$a1" status --short) >/dev/null 2>&1
      by_code $? ;;
    mktemp) (f=$(mktemp) && [ -f "$f" ] && rm "$f") 2>/dev/null; by_code $? ;;
    write-read) (echo ok >"$a1" && [ "$(cat "$a1")" = ok ] && rm "$a1") 2>/dev/null; by_code $? ;;
    *) out error unknown-kind ;;
  esac
}

# The list is read on fd 9: probes get /dev/null as stdin and cannot eat the next lines.
while IFS=$TAB read -r name kind a1 a2 a3 <&9; do
  [ -n "$name" ] || continue
  probe </dev/null
done 9<"$1"
`;

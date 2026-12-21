dir=$1; shift
terminated=0
trap 'terminated=1; trap "" TERM' TERM
printf ready >&3; exec 3>&-
attempt=0
while [ ! -f "$dir/start" ] && [ "$terminated" = 0 ]; do
  attempt=$((attempt + 1)); [ "$attempt" -lt 100 ] || exit 125
  sleep 0.05 & wait $!
done
[ "$terminated" = 0 ] || exit 143
"$@" <"$dir/prompt.txt" >"$dir/stdout.log" 2>"$dir/stderr.log" &
child=$!
wait "$child"; code=$?
if [ "$terminated" = 1 ]; then
  attempt=0; child_live=1
  while [ "$attempt" -lt 100 ]; do
    attempt=$((attempt + 1))
    /bin/ps -axo pid=,pgid=,stat= >"$dir/group.tmp" & probe=$!
    # A concurrent TERM can interrupt ps, not just the original child.
    wait "$probe" || { sleep 0.05 & wait $!; continue; }
    work=0; child_live=0
    while read -r pid pgid stat; do
      [ "$pgid" = "$$" ] || continue
      [ "$pid" = "$$" ] || [ "$pid" = "$probe" ] && continue
      case "$stat" in Z*|X*) continue ;; esac
      work=1
      [ "$pid" != "$child" ] || child_live=1
    done <"$dir/group.tmp"
    [ "$work" = 1 ] || break
    sleep 0.05 & wait $!
  done
  if [ "$child_live" = 0 ]; then
    wait "$child"; final=$?
    [ "$final" = 127 ] || code=$final
  fi
  # Only this path handled TERM. The trap can also run after a normal exit is published.
  printf '' >"$dir/exit-term"
fi
printf "%s" "$code" >"$dir/exit.tmp" && mv "$dir/exit.tmp" "$dir/exit"
exit "$code"

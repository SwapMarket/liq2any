#!/usr/bin/env bash
# Let another user on this machine, such as a rebalancing service's, run one maker's withdrawals of USDT0 on Polygon and of
# L-USDt and L-BTC on Liquid, and nothing else.
#
#   sudo ./allow-withdraw.sh USER [NAME]       sudo ./allow-withdraw.sh --remove USER [NAME]
#
# NAME is the maker's folder under /var/lib/liq2any, "main" by default. It writes /etc/sudoers.d/liq2any-withdraw-NAME-USER, which
# lets USER run, as the maker's own user liq2any and never as root, without a password:
#
#   sudo -n -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/NAME/maker.json polygon usdt AMOUNT
#   sudo -n -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/NAME/maker.json liquid usdt AMOUNT
#   sudo -n -u liq2any /opt/liq2any/liq2any-maker withdraw /var/lib/liq2any/NAME/maker.json liquid gas AMOUNT
#
# Not POL ("polygon gas"): it pays for the maker's claims. The maker sends a withdrawal only to withdraw_to in its signer's
# config, refuses while any swap is open, and keeps its folder, keys and signer's socket to liq2any alone: USER gets no other
# access to them.
set -euo pipefail

opt=${LIQ2ANY_OPT:-/opt/liq2any}
data=${LIQ2ANY_DATA:-/var/lib/liq2any}
usage() { sed -n '5p' "$0" | sed 's/^# *//' >&2; exit 2; }
die() { echo "allow-withdraw: $*" >&2; exit 1; }

remove=0
if [ "${1:-}" = --remove ]; then remove=1; shift; fi
user=${1:-}
name=${2:-main}
[ -n "$user" ] && [ $# -le 2 ] || usage
[[ "$user" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die "not a user name: '$user'"
[[ "$name" =~ ^[a-z0-9][a-z0-9-]{0,30}$ ]] || die "a maker's name is lowercase letters, digits and dashes: '$name'"
[ "$(id -u)" = 0 ] || die "run it with sudo"
file="/etc/sudoers.d/liq2any-withdraw-$name-$user"

if [ "$remove" = 1 ]; then
  rm -f "$file"
  echo "removed $file"
  exit 0
fi
id "$user" >/dev/null 2>&1 || die "no user $user on this machine"
[ "$user" != liq2any ] && [ "$user" != root ] || die "$user needs no permission for this"
[ -f "$data/$name/maker.json" ] || die "no maker at $data/$name"
[ -x "$opt/liq2any-maker" ] || die "no maker installed at $opt"
command -v visudo >/dev/null || die "needs sudo's visudo"

# The amount is sudo's wildcard, which matches anything, spaces too: the maker takes exactly one amount, and refuses anything
# more as a usage error.
w="$opt/liq2any-maker withdraw $data/$name/maker.json"
rule="$user ALL=(liq2any) NOPASSWD: $w polygon usdt *, $w liquid usdt *, $w liquid gas *"
tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
printf '# Written by liq2any allow-withdraw.sh: %s may withdraw maker %s'"'"'s USDT0, L-USDt and L-BTC, as liq2any, and nothing else.\n%s\n' \
  "$user" "$name" "$rule" > "$tmp"
visudo -cq -f "$tmp" || die "sudo didn't accept the rule, so nothing was changed"
install -m 440 -o root -g root "$tmp" "$file"
echo "wrote $file. As $user:"
echo "  sudo -n -u liq2any $w <polygon usdt|liquid usdt|liquid gas> AMOUNT"

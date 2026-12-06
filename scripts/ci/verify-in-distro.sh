#!/bin/sh
# Runs `npm run verify` as an ordinary user inside a container of one Linux distribution.
#
# Called by .github/workflows/linux-distros.yml, as root, with the repository mounted read-only at
# /source and a Node.js installation at /opt/node. It installs what docs/linux.md names for the
# distribution (bubblewrap and socat for the agent's sandbox, libatomic for the Node.js build of
# nodejs.org) and what a container image leaves out of a server's base system, makes a user,
# copies the repository into that user's home and runs there: the bridge is meant to run as an
# ordinary user, and many tests are about what such a user may not do.
set -eu

# How the process table names a command: the tests find a command they started by this line.
command_line_of_sleep() {
  sleep 5 &
  sleeper=$!
  sleep 1
  tr '\0' ' ' < "/proc/$sleeper/cmdline"
  kill "$sleeper"
}

echo "::group::Packages"
echo "sleep 5 as the image runs it: $(command_line_of_sleep)"
if command -v dnf > /dev/null 2>&1; then
  # --allowerasing: an image may hold coreutils as one binary, in place of which a server holds
  # the ordinary package.
  dnf install -y --allowerasing coreutils bubblewrap socat libatomic git tar gzip xz findutils procps-ng \
    shadow-utils util-linux
elif command -v apt-get > /dev/null 2>&1; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y --no-install-recommends coreutils curl bubblewrap socat libatomic1 git ca-certificates procps \
    xz-utils
else
  echo "this script knows no package manager of this distribution" >&2
  exit 1
fi
echo "sleep 5 with the packages installed: $(command_line_of_sleep)"
echo "::endgroup::"

useradd --create-home --shell /bin/sh bridge
home=$(getent passwd bridge | cut -d: -f6)
cp -a /source "$home/bridge"
chown -R bridge:bridge "$home/bridge"

# Everything below runs as that user, with an environment that holds nothing of the runner's and
# in a session of its own, as after a login or under a service manager. Without that the tests
# would run in process group 1, the group of the container's first process, which no process of a
# user is in on a real machine.
as_user() {
  runuser -u bridge -- env -i \
    HOME="$home" USER=bridge LOGNAME=bridge \
    PATH=/opt/node/bin:/usr/local/bin:/usr/bin:/bin \
    TMPDIR=/tmp LANG=C.UTF-8 CI=true BRIDGE_REQUIRE_SANDBOX=1 \
    setsid --wait "$@"
}

# A Node.js that does not start here starts nothing below: say so in a line of its own.
as_user node --version > /dev/null

echo "::group::The machine"
echo "node: $(as_user node --version)"
sed -n 's/^PRETTY_NAME=//p' /etc/os-release
echo "kernel: $(uname -r)"
echo "C library: $(ldd --version 2>&1 | head -n 1)"
echo "bubblewrap: $(bwrap --version)"
echo "socat: $(socat -V 2>&1 | sed -n 2p)"
echo "user namespaces allowed: $(cat /proc/sys/user/max_user_namespaces 2> /dev/null || echo unknown)"
echo "SELinux enforcing: $(cat /sys/fs/selinux/enforce 2> /dev/null || echo "not there")"
echo "::endgroup::"

# What the agent's sandbox does for every command: a user namespace of its own inside bubblewrap.
# Failing here says in one line what a hundred failing tests would say otherwise.
echo "::group::The sandbox, by hand"
as_user bwrap --ro-bind / / --unshare-net --unshare-pid --proc /proc --dev /dev --cap-drop ALL \
  unshare --user --map-root-user --pid --mount --fork true
echo "a namespace inside bubblewrap: made"
echo "::endgroup::"

as_user sh -c 'cd "$HOME/bridge" && npm ci --ignore-scripts'
if ! as_user sh -c 'cd "$HOME/bridge" && npm run verify'; then
  # `verify` stops at its first step that fails. While a distribution is being brought up, the
  # tests that start the real binaries are worth seeing in the same run.
  echo "::group::The tests with the real binaries, after a run that failed"
  as_user sh -c 'cd "$HOME/bridge" && npm run test:contract' || true
  echo "::endgroup::"
  exit 1
fi

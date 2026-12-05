# Linux 머신 준비

Linux(서버)에서 브리지를 돌리기 전에 필요한 것입니다. 아래 내용은 Ubuntu 러너에서 실제 Claude Code 바이너리로 확인한 결과이며,
근거는 [실측 기록](probes.md)의 Linux 절에 있습니다. Codex는 아직 Linux에서 확인하지 않았습니다.

## 1. 필수 패키지

```bash
sudo apt-get install -y bubblewrap socat
```

Claude Code는 Linux에서 **모든 셸 명령을 bubblewrap 안에서** 실행합니다. 둘 중 하나라도 없으면 에이전트는 명령을 하나도
실행하지 않고 "Sandbox is required but failed to initialize"로 거부합니다.

## 2. Ubuntu: AppArmor 프로파일 교체

Ubuntu의 기본 프로파일(`bwrap-userns-restrict`)은 bubblewrap은 시작시키지만 그 안에서 도는 프로세스의 권한을 모두 빼앗습니다.
그러면 샌드박스가 명령마다 다음 오류로 실패합니다.

```text
apply-seccomp: write /proc/self/setgroups (nested userns is capability-restricted; caller must provide CAP_SYS_ADMIN): Permission denied
```

bubblewrap을 제한 없이 실행하도록 프로파일을 바꿉니다. 이 설정은 그 머신에서 bubblewrap을 쓰는 **모든 프로그램**에 적용되므로,
다른 용도로도 쓰는 머신이라면 받아들일 수 있는지 먼저 판단하세요.

```bash
# 기본 프로파일을 끄고 내린다
sudo ln -sf /etc/apparmor.d/bwrap-userns-restrict /etc/apparmor.d/disable/
sudo apparmor_parser -R /etc/apparmor.d/bwrap-userns-restrict

# bubblewrap용 프로파일을 넣고 올린다
sudo tee /etc/apparmor.d/bwrap > /dev/null <<'PROFILE'
abi <abi/4.0>,
include <tunables/global>

profile bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
  include if exists <local/bwrap>
}
PROFILE
sudo apparmor_parser -r /etc/apparmor.d/bwrap
```

`kernel.apparmor_restrict_unprivileged_userns`가 1인 머신에서는 위 프로파일이 bubblewrap에 필요한 권한을 줍니다.

## 3. 확인

샌드박스가 실제로 하는 일, 곧 bubblewrap **안에서** 네임스페이스를 하나 더 만드는 것을 직접 해 봅니다. 아무 출력 없이 끝나면
정상입니다. bubblewrap만 따로 실행해 보는 것으로는 2번의 문제를 잡지 못합니다.

```bash
bwrap --ro-bind / / --unshare-net --unshare-pid --proc /proc --dev /dev --cap-drop ALL \
  unshare --user --map-root-user --pid --mount --fork true
```

## 알아 둘 제한

- **명령은 샌드박스를 벗어날 수 없습니다.** macOS에서는 샌드박스 밖 실행을 Slack에서 승인할 수 있지만, Linux에서는 승인해도
  명령이 샌드박스 안에서 실행됩니다. `docker`처럼 샌드박스 밖이 꼭 필요한 작업은 그 서버에서 직접 하거나 Mac에서 시켜야 합니다.
- **에이전트의 명령은 호스트의 다른 프로세스를 보지 못합니다.** `ps`, `pgrep`, `kill`은 그 명령 자신의 프로세스만 다룹니다.
- **프로젝트 디렉터리에 빈 파일이 생길 수 있습니다.** Linux 샌드박스는 막아야 하는 경로가 없으면 그 자리에 0바이트 파일을 만들고
  세션이 끝나도 지우지 않습니다(실측). 프로젝트 최상위에 `.env`, `.env.local` 같은 이름과 `package.json`, `package-lock.json`,
  `yarn.lock`, `pnpm-lock.yaml`, `bunfig.toml`, `.npmrc`, `.yarnrc`, `.yarnrc.yml`, `.gitmodules`가 빈 파일로 남을 수 있습니다.
  원래 없던 파일이라면 지워도 됩니다. 브리지가 이 파일들을 스스로 치우는 것은 아직 구현되지 않았습니다.

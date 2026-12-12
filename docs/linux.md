# Linux 머신 준비

Linux(서버)에서 브리지를 돌리기 전에 필요한 것입니다. 아래 내용은 CI에서 실제 Claude Code 바이너리로 확인한 결과이며,
근거는 [실측 기록](probes.md)의 Linux 절에 있습니다. Codex는 아직 Linux에서 확인하지 않았습니다.

## 확인한 배포판

| 배포판                            | 확인한 곳            | C 라이브러리 | bubblewrap |
| --------------------------------- | -------------------- | ------------ | ---------- |
| Ubuntu 26.04                      | GitHub 러너에서 직접 | glibc 2.43   | 0.11.1     |
| Ubuntu 24.04                      | 러너 위의 컨테이너   | glibc 2.39   | 0.9.0      |
| Ubuntu 22.04                      | 러너 위의 컨테이너   | glibc 2.35   | 0.6.1      |
| Debian 13                         | 러너 위의 컨테이너   | glibc 2.41   | 0.12.0     |
| Debian 12                         | 러너 위의 컨테이너   | glibc 2.36   | 0.8.0      |
| Amazon Linux 2023 (x86-64, ARM64) | 러너 위의 컨테이너   | glibc 2.34   | 0.12.0     |
| CentOS Stream 10                  | 러너 위의 컨테이너   | glibc 2.39   | 0.10.0     |
| CentOS Stream 9                   | 러너 위의 컨테이너   | glibc 2.34   | 0.6.3      |
| AlmaLinux 9                       | 러너 위의 컨테이너   | glibc 2.34   | 0.6.3      |

모두 일반 사용자로 `npm run verify` 전체(실제 Claude Code 바이너리를 띄우는 테스트 포함)가 통과했고, 커밋마다 CI가 다시
확인합니다(`ci`, `linux-distros` 워크플로). Amazon Linux 2023만 ARM64에서도 확인했고 나머지는 x86-64입니다.

**RHEL 8 계열은 대상이 아닙니다.** AlmaLinux 8(glibc 2.28, bubblewrap 0.4.0)에서 Node.js 26과 Claude Code 바이너리는 시작하고
실제 바이너리 테스트 305개 중 304개가 통과하지만, 네트워크 승인 테스트 1개가 실패합니다(그 배포판의 `curl`로 `0.0.0.0`에
닿으려는 명령이 승인 요청으로 이어지지 않았습니다. 원인은 더 보지 않았습니다). 린트 도구(Biome)도 glibc 2.29 이상을
요구해 그곳에서는 돌지 않습니다. C 라이브러리가 그보다 오래된 Amazon Linux 2와 CentOS 7은 확인하지 않았습니다.

**실제 머신**으로는 Amazon Linux 2023(EC2, x86-64) 한 대에서 `doctor`가 샌드박스 항목까지 통과하고 Slack에서 시킨 작업이
동작하는 것을 확인했습니다(2026-12-06). 다른 배포판은 아직 실제 머신에서 확인하지 않았습니다.

컨테이너로 확인되는 것은 그 배포판의 패키지, C 라이브러리, bubblewrap입니다. **커널은 러너(Ubuntu)의 것**이므로, 배포판 자신의
커널과 SELinux가 샌드박스를 막는지는 여기서 드러나지 않습니다. 실제 머신에서는 `node src/cli.ts doctor`의 샌드박스 항목이
그것을 직접 해 봅니다(3번의 명령과 같은 일).

## 1. Node.js 26과 필수 패키지

Node.js는 26 이상이어야 합니다. 배포판 패키지의 Node.js는 대개 더 낮습니다(확인한 Amazon Linux 2023 머신의 `/usr/bin/node`는
20이었습니다). 낮은 버전에서는 `npm ci`가 `EBADENGINE`으로 설치를 거부하고, `node src/cli.ts …`는
`Unknown file extension ".ts"`로 끝납니다. nodejs.org의 바이너리를 `/usr/local`에 설치하는 방법입니다.

```bash
cd /tmp
ARCH=$(uname -m | sed 's/x86_64/x64/; s/aarch64/arm64/')
BASE=https://nodejs.org/dist/latest-v26.x
FILE=$(curl -fsSL $BASE/SHASUMS256.txt | grep -o "node-v[0-9.]*-linux-$ARCH.tar.xz" | head -1)
curl -fsSLO $BASE/$FILE
curl -fsSL $BASE/SHASUMS256.txt | grep " $FILE\$" | sha256sum -c -   # ...: OK 가 나와야 합니다
sudo tar -xJf $FILE -C /usr/local --strip-components=1
hash -r; command -v node; node --version                              # /usr/local/bin/node, v26.x
```

그리고 다음 패키지가 필요합니다.

```bash
# Debian, Ubuntu
sudo apt-get install -y bubblewrap socat libatomic1

# Amazon Linux 2023, CentOS Stream·Rocky·Alma 같은 RHEL 계열
sudo dnf install -y bubblewrap socat libatomic
```

- **bubblewrap, socat**: Claude Code는 Linux에서 **모든 셸 명령을 bubblewrap 안에서** 실행합니다. 둘 중 하나라도 없으면 Claude
  Code는 명령을 하나도 실행하지 않고 "Sandbox is required but failed to initialize"로 거부합니다.
- **libatomic**: nodejs.org가 배포하는 Node.js 26 바이너리가 이 라이브러리를 씁니다. 없으면 `node`가
  `error while loading shared libraries: libatomic.so.1`로 시작하지 않습니다(세 배포판의 최소 이미지에서 모두 그랬습니다).
  배포판 패키지로 설치한 Node.js라면 의존성으로 함께 들어옵니다.

브리지는 시작할 때 샌드박스를 직접 점검하고, 동작하지 않으면 에이전트를 아예 시작하지 않습니다. 그 머신의 봇은 모든 작업
요청에 "이 머신에서 샌드박스가 동작하지 않아 에이전트를 시작할 수 없습니다"라고 답하고, `node src/cli.ts doctor`의 샌드박스
항목이 실패로 나옵니다. 아래 2번의 문제도 같은 모습으로 드러납니다.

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

확인한 절차(이 저장소의 CI)는 프로파일을 바꾸기 전에 다음 설정도 함께 내립니다. 이 값을 1로 둔 채 프로파일만으로 충분한지는
확인하지 않았습니다.

```bash
sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0
```

이 명령의 효과는 재부팅하면 사라집니다. 유지하려면 `/etc/sysctl.d/` 아래 파일에 같은 값을 적습니다.

## 3. 확인

샌드박스가 실제로 하는 일, 곧 bubblewrap **안에서** 네임스페이스를 하나 더 만드는 것을 직접 해 봅니다. 아무 출력 없이 끝나면
정상입니다. bubblewrap만 따로 실행해 보는 것으로는 2번의 문제를 잡지 못합니다.

```bash
bwrap --ro-bind / / --unshare-net --unshare-pid --proc /proc --dev /dev --cap-drop ALL \
  unshare --user --map-root-user --pid --mount --fork true
```

## 4. 설정하고 서비스로 등록하기

머신마다 Slack 앱이 하나씩 필요합니다([Slack 앱 만들기](setup-slack-app.md)). 다른 머신의 토큰을 같이 쓰면 두 데몬이
이벤트를 나눠 받습니다. Discord로 설정하려면(실험 단계) [Discord 봇 만들기](setup-discord-app.md)를 따라 봇을 만들고
아래의 `init` 대신 `init --discord`를 실행합니다.

```bash
npm ci
node src/cli.ts init
node src/cli.ts doctor            # 샌드박스 항목이 이 머신의 커널에서 직접 해 본 결과입니다
node src/cli.ts deploy            # 현재 커밋을 릴리스로 만듭니다
node src/cli.ts service install   # systemd 사용자 서비스로 등록하고 시작합니다
node src/cli.ts service status
```

이후 업데이트는 `git pull` 뒤 `node src/cli.ts deploy`입니다.

- **서비스**는 `~/.config/systemd/user/slack-agent-bridge.service`이고 `systemctl --user`로 다룹니다. root가 필요 없고,
  systemd 243 이상이면 됩니다. 데몬이 죽으면 10초 뒤 다시 시작합니다. 데몬이 로그 밖으로 찍는 것은 journal이 아니라
  `~/.local/state/slack-agent-bridge/logs/`의 `daemon.out.log`와 `daemon.err.log`에 쌓입니다.
- **부팅할 때 시작하려면 그 계정의 lingering이 켜져 있어야 합니다.** `service install`이 켜 보고, 켜지 못하면 한 번
  실행할 명령(`sudo loginctl enable-linger <uid>`)을 알려 줍니다. 꺼져 있으면 브리지는 그 계정이 로그인할 때 시작하고
  로그아웃하면 멈춥니다. `doctor`의 "부팅 시 시작" 항목이 지금 상태를 말해 줍니다. `service uninstall`은 lingering을
  그대로 둡니다.
- **직접 실행한 브리지(`node src/cli.ts run`)가 떠 있으면 먼저 멈춥니다.** 그 브리지가 도는 동안에는
  `service install`, `service start`, `service restart`가 아무것도 바꾸지 않고 그렇게 알려 줍니다. `init`도
  같습니다(이미 설정된 머신이라 바꿀 것이 없을 때는 이미 설정되어 있다고만 합니다). `deploy`는 그것을 살피지 않으니,
  서비스가 이미 설치된 머신에서 직접 실행한 브리지를 띄운 채 배포하지 마세요. 서비스가 올라와 있으면 새 버전이
  연결되기를 기다리다 되돌리고, `service stop`으로 멈춰 둔 서비스면 릴리스만 바꾸고 서비스가 멈춰 있다고 알려 줍니다.
- **`su`나 `sudo -u`로 들어온 셸**에서는 그 계정의 사용자 관리자에 닿지 못할 수 있습니다(그 계정으로 로그인한 세션이
  없고 lingering도 꺼져 있을 때). 그러면 `service` 명령이 한 줄로 그렇게 말하고 끝납니다. 그 계정으로 직접 로그인하거나
  lingering을 켠 뒤 다시 실행합니다.
- **`deploy`의 CI 확인**: `gh`가 없는 서버에서는 GitHub 공개 API에 자격증명 없이 묻습니다(주소당 시간에 60번까지).
  비공개 저장소는 `gh`를 설치해 로그인하거나 `deploy --no-ci-check`를 씁니다.
- `service stop`으로 멈춘 서비스는 사용자 관리자가 다시 시작될 때(부팅, 로그인) 다시 올라옵니다. `service restart`는
  멈춰 있던 서비스도 시작합니다. 멈춰 있는 동안 `doctor`의 `서비스` 항목은 `서비스가 올라와 있지 않습니다.`라고 하고,
  서비스 정의가 없는 머신에서만 `서비스가 등록되어 있지 않습니다.`라고 합니다.
- systemd가 없는 Linux(컨테이너 등)에서는 `service` 명령이 그렇게 말하고 끝납니다. `tmux` 같은 데서
  `node src/cli.ts run`으로 직접 실행합니다.

## 서버에서 테스트를 돌릴 때

브리지를 쓰는 데는 필요 없고, 그 머신에서 `npm run verify`를 돌려 볼 때만 해당합니다.

- 테스트는 자기가 시작시킨 명령(`sleep 30`)을 프로세스 목록에서 명령줄로 찾습니다. coreutils가 단일 바이너리 패키지
  (`coreutils-single`)로 설치된 곳에서는 그 명령이 `/usr/bin/coreutils --coreutils-prog-shebang=sleep /usr/bin/sleep 30`으로
  보여서 테스트 6개가 시간 초과로 실패합니다(Amazon Linux 2023과 CentOS Stream 9의 컨테이너 이미지가 그렇습니다).
  `sudo dnf install -y --allowerasing coreutils`로 일반 패키지로 바꾸면 통과합니다. 브리지 자신은 프로세스를 그룹 번호로
  다루므로 이 차이의 영향을 받지 않습니다.
- 네트워크 승인 테스트 3개는 `/usr/bin/curl`이 없으면 건너뜁니다.
- 컨테이너 안에서 돌린다면 테스트를 별도 세션에서 시작하세요(`setsid --wait npm run verify`). 컨테이너의 첫 프로세스에서
  이어받은 프로세스 그룹 1번에서는 테스트 1개가 실패합니다. 컨테이너에서 bubblewrap이 자기 `/proc`을 마운트하려면
  `docker run --privileged`도 필요합니다. CI가 하는 그대로는 `scripts/ci/verify-in-distro.sh`에 있습니다.

## 알아 둘 제한

- **`agent.env`의 변수는 명령에 보이지 않습니다.** macOS에서는 자격증명과 이름이 비밀값처럼 보이는 변수만 명령에서 가려지지만,
  Linux에서는 에이전트 환경에서 `PATH`, `HOME`, `TMPDIR`, `LANG`, 계정 이름만 명령에 전달하고 나머지는 모두 지웁니다.
  Claude Code의 자격증명 스크럽 옵션이 Linux에서는 명령의 쓰기를 작업 디렉터리 밖(`/home`, `/tmp`, `/var`)까지 열어 버리기
  때문에(실측), 브리지는 Linux에서 그 옵션 대신 샌드박스 자체의 설정으로 환경을 가립니다.
- **명령은 샌드박스를 벗어날 수 없습니다.** macOS에서는 샌드박스 밖 실행을 Slack에서 승인할 수 있지만, Linux에서는 승인해도
  명령이 샌드박스를 벗어나지 못하므로 브리지가 그런 요청을 묻지 않고 거부합니다. 스레드에는 정책이 거부했다는 안내가 올라오고,
  에이전트에는 샌드박스 안에서 하라고 알립니다. `docker`처럼 샌드박스 밖이 꼭 필요한 작업은 그 서버에서 직접 하거나 Mac에서
  시켜야 합니다.
- **실행 관련 파일은 Linux에서도 명령으로부터 닫습니다.** 작업 디렉터리 최상위의 `CLAUDE.md`, `CLAUDE.local.md`,
  `AGENTS.md`, `.claude`, `.codex`, `.envrc`, `.husky`, `.github/workflows`는 샌드박스 안의 명령이 만들지도 고치지도 못합니다
  (실측: 없는 항목은 만들 수 없고, 있는 항목은 쓰기·이름 바꾸기·지우기가 모두 거부됩니다). 이 파일들은 편집 도구로만
  바뀌고, 편집 도구는 항상 묻습니다. macOS와 다른 점이 두 가지 있습니다(둘 다 실측).
  - **항목이 심볼릭 링크이면**(예: `CLAUDE.md`가 `AGENTS.md`를 가리키는 링크) 링크가 가리키는 대상은 지켜지지만, 링크
    자체는 명령이 지우거나 다른 파일로 바꿔 놓을 수 있습니다.
  - **git 저장소가 아닌 프로젝트에서는** 명령이 `.git` 디렉터리를 새로 만들어 훅과 설정을 넣을 수 있습니다. 이미 있는
    저장소의 `.git/hooks`와 `.git/config`는 지켜집니다.

  이런 프로젝트를 자동 모드로 맡기는 것이 걱정되면 승인 모드를 쓰세요.
- **명령 안에서 `git add -A`와 `git add .`가 실패합니다.** Claude Code의 Linux 샌드박스는 존재하지 않는 이름 몇 개
  (`.bashrc`, `.gitconfig`, `.gitmodules`, `.mcp.json`, `.vscode`, `.idea`, 닫힌 항목 등)를 명령에게 장치 파일로 보여 주는데,
  git이 그것을 추가하지 못합니다(종료 코드 128). 에이전트에게는 파일을 이름으로 추가하라고 지침으로 알립니다. 샌드박스 밖의
  git에는 그 이름들이 보이지 않습니다.
- **에이전트의 명령은 호스트의 다른 프로세스를 보지 못합니다.** `ps`, `pgrep`, `kill`은 그 명령 자신의 프로세스만 다룹니다.
- **샌드박스가 프로젝트에 남기는 것은 세션이 끝날 때 치웁니다.** 명령을 실행하면 Claude Code가 프로젝트에 빈
  `.claude/.cc-writes/`를 만들고, git 저장소라면 `.git/` 안에 빈 디렉터리 몇 개(`worktrees`, `remotes` 등)와 0바이트
  `config.worktree`를 만듭니다(실측). 브리지는 세션이 끝난 뒤 이것들 가운데 세션을 시작하기 전에 없었고 지금 비어 있는
  것만 지웁니다. 명령이 도는 도중에 중지해도 프로젝트에 남는 것이 없었습니다(실측). 데몬이나 에이전트가 강제로 죽으면
  치우지 못하고 남을 수 있는데, 비어 있는 것들이라 지워도 됩니다.

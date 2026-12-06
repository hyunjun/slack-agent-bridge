# slack-agent-bridge

Slack 스레드를 같은 머신에서 도는 Claude Code / Codex CLI 세션에 연결하는 작은 데몬입니다.

- 머신마다 데몬 하나와 Slack 앱(봇) 하나. 중앙 서버가 없고, Socket Mode라 열어야 할 포트도 없습니다.
- 스레드 하나가 작업 하나입니다. 읽기와 검색은 자동이고, 파일 수정과 명령 실행은 스레드마다
  `승인`과 `자동`을 언제든 바꿀 수 있습니다.
- 에이전트는 Amazon Bedrock 자격증명으로 동작합니다.
- 봇 세션은 개인 에이전트 설정과 분리된 전용 프로파일로 실행되고, 에이전트가 실행하는 셸 명령은 OS 샌드박스
  안에서 돕니다.

> 현재 단계: macOS에서 봇에게 보내는 DM으로 Claude Code를 쓰는 범위까지 구현되어 있습니다.
> Codex, 채널에서의 사용, Linux 서비스 등록은 다음 단계입니다. Linux 준비 사항은
> [docs/linux.md](docs/linux.md)를 보세요.

## 설치

필요한 것: macOS, Node 26 이상, git, 그리고 로그인까지 마친 GitHub CLI(`gh auth login`).

이 저장소를 클론한 디렉터리에서:

```sh
npm ci
```

1. **Slack 앱 만들기.** 머신마다 앱 하나가 필요합니다. [docs/setup-slack-app.md](docs/setup-slack-app.md)를
   따라 앱을 만들고 토큰 두 개(`xoxb-…`, `xapp-…`)를 준비합니다.
2. **처음 설정.** 터미널에서 묻는 대로 답합니다. 토큰과 Bedrock 키는 입력해도 화면에 보이지 않습니다.

   ```sh
   node src/cli.ts init
   ```

   - Slack 토큰을 확인하고, 화면에 나온 **페어링 코드**를 Slack에서 봇에게 DM으로 보내면 그 계정이
     이 머신의 소유자가 됩니다. 이후 이 머신은 소유자의 메시지에만 반응합니다.
   - 머신 이름, Bedrock 키·리전·모델, 첫 프로젝트 디렉터리를 묻습니다.
   - 결과는 `~/.config/slack-agent-bridge/`에 `config.json`, `slack.env`, `agent.env`로 저장됩니다
     (본인만 읽을 수 있는 권한).
   - 이미 설정된 머신을 다시 설정하려면 `init --force`를 씁니다(데몬이 돌고 있으면 먼저 `service stop`). 이전
     `config.json`은 `config.json.bak`으로 남습니다.

3. **점검.** 이 머신에서 브리지가 동작할 수 있는지 항목별로 확인합니다.

   ```sh
   node src/cli.ts doctor          # --offline: Slack에 묻지 않음, --live: 실제 모델 호출 1회(유료)
   ```

4. **배포와 서비스 등록.** 데몬은 작업 사본이 아니라 커밋 하나를 복사한 릴리스 디렉터리에서 실행됩니다.

   ```sh
   node src/cli.ts deploy          # 현재 커밋을 릴리스로 만들고, 서비스가 돌고 있으면 교체·재시작
   node src/cli.ts service install # 로그인할 때 자동 시작되는 서비스로 등록
   ```

   `deploy`는 다음이 모두 맞을 때만 진행합니다.
   - 작업 사본에 커밋하지 않은 변경이나 추적되지 않는 파일이 없다.
   - 배포할 커밋의 CI가 성공했다. `gh`로 확인하며, 확인할 수 없으면 배포하지 않습니다(`--no-ci-check`로 건너뜀).
   - 새 릴리스의 점검이 통과한다. 설정에 적힌 프로젝트 디렉터리가 모두 있어야 합니다.
   - 진행 중인 작업이 없다(`--force`로 강행).

   이후 업데이트는 `git pull` 뒤 `node src/cli.ts deploy`입니다. 새 릴리스가 90초 안에 정상 상태가
   되지 않으면 이전 릴리스로 되돌립니다.

   `service install`은 그 시점의 Node 경로와 `PATH`를 서비스 정의에 적습니다. Node를 업그레이드했거나
   에이전트의 명령이 써야 할 도구의 경로가 바뀌었으면 다시 실행합니다.

   잠깐 써 보기만 할 때는 `node src/cli.ts run`으로 터미널에서 직접 실행할 수 있습니다.

5. **처음 써 보기.** Slack의 앱 목록에서 봇을 열고 DM을 보냅니다. 예: `hello.txt 파일 하나 만들어줘`.
   메시지에 👀가 달리고 스레드가 생기며, 파일을 만들기 전에 승인 카드가 올라옵니다. 승인하면 첫 프로젝트
   디렉터리(`~/agent-scratch`)에 파일이 생기고 답변이 옵니다. 반응이 없으면 `node src/cli.ts doctor`와
   로그(`~/.local/state/slack-agent-bridge/logs/bridge.log`)를 봅니다.

`init`은 머신마다 한 번만 합니다. 작업할 디렉터리를 더 등록하는 방법은 아래
[프로젝트 추가](#프로젝트작업-디렉터리-추가)에 있습니다.

## Slack에서 쓰기

- 봇에게 **DM**을 보내면 새 작업이 시작됩니다. 받은 메시지에는 👀 반응이 달립니다. 10초 안에 반응이
  없으면 그 머신이 메시지를 받지 못한 것입니다(꺼져 있거나 잠든 상태). 30초 넘게 늦게 도착한 메시지는
  실행하지 않고 늦게 도착했다고 알립니다.
- 작업마다 스레드가 하나 생깁니다. **스레드에 답글**을 달면 그 작업을 이어갑니다.
- 새 작업 메시지 맨 앞에 지시어를 붙일 수 있습니다: `auto: 테스트 고쳐줘`, `website: 빌드 확인해줘`
  (`[website] 빌드 확인해줘`도 같습니다), `ask: claude: …`. 콜론 뒤는 띄어 씁니다. 등록되지 않은
  `[별칭]`을 쓰면 작업을 시작하지 않고 그렇다고 알립니다.
- 수정이나 명령 실행이 필요하면 **승인 카드**가 스레드에 올라옵니다. 버튼으로 승인·거부하거나,
  답글을 달면 그 내용이 거부 사유로 에이전트에 전달됩니다.
- 첨부 파일은 아직 읽지 않습니다.

| 명령                                                       | 하는 일                                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `!help` (`!도움말`)                                        | 도움말                                                                               |
| `!status` (`!상태`)                                        | 이 머신에서 진행 중인 작업                                                           |
| `!stop` (`!중지`), `!stop all`                             | 이 스레드의 작업 중지, 모든 작업 중지                                                |
| `!mode ask`, `!mode auto` (`!ask` `!auto` `!승인` `!자동`) | 승인 모드와 자동 모드 전환 (카드의 버튼으로도 가능). `!mode`만 쓰면 현재 모드를 표시 |
| `!new`                                                     | 이 스레드에서 새 대화로 다시 시작                                                    |
| `!projects`                                                | 등록된 프로젝트                                                                      |
| `!version`                                                 | 브리지 버전                                                                          |

`!mode`와 `!new`는 작업 스레드 안에서 씁니다.

모드는 두 가지입니다.

- **승인(ask)**, 기본값: 작업 디렉터리 안 읽기·검색과 읽기 전용 명령은 바로 하고, 수정과 실행은 묻습니다.
- **자동(auto)**: 작업 디렉터리 안의 파일 수정과 샌드박스 안에서 도는 명령은 묻지 않습니다. 다음은 자동
  모드에서도 묻습니다.
  - 편집 도구로 작업 디렉터리 밖을 읽는 것, 작업 디렉터리와 `allowWrite` 디렉터리 밖을 고치는 것
  - 허용하지 않은 네트워크 호스트에 접속하는 것
  - 샌드박스 밖에서 명령을 실행하는 것
  - 나중에 코드를 실행하거나 이후 세션을 좌우하는 파일(`.git` 안의 파일, `CLAUDE.md`, `.github/workflows` 등)을
    편집 도구로 고치는 것. 샌드박스 안의 명령은 이런 파일을 고칠 수 없습니다(범위는 아래 "알아 둘 것").

샌드박스 안의 명령은 작업 디렉터리, `allowWrite`에 적은 디렉터리, 에이전트의 임시 디렉터리 밖에는 쓸 수 없습니다.
읽기는 보호 경로가 아니면 작업 디렉터리 밖도 가능합니다. 보호 경로(`~/.ssh`, `~/.aws`, 프로젝트의 `.env` 등)는 어떤
모드에서도 거부합니다.

## 프로젝트(작업 디렉터리) 추가

에이전트는 등록된 디렉터리에서만 일합니다. `init`이 등록하는 것은 연습용 `~/agent-scratch` 하나이고, 실제
저장소는 설정 파일에 별칭과 함께 추가합니다. 디렉터리마다 `init`을 다시 할 필요는 없습니다.

1. `~/.config/slack-agent-bridge/config.json`의 `projects`에 별칭과 경로를 추가합니다. 경로는 이미 있는
   디렉터리여야 하고, 심볼릭 링크를 거치지 않는 실제 경로여야 합니다.

   ```json
   "projects": {
     "scratch": { "path": "~/agent-scratch" },
     "myrepo": { "path": "~/programming/myrepo" }
   }
   ```

2. `node src/cli.ts doctor`로 그 프로젝트를 열 수 있는지 확인합니다(프로젝트 항목에 이유와 함께 나옵니다).
3. `node src/cli.ts service restart`로 데몬이 설정을 다시 읽게 합니다.
4. Slack에서 `[myrepo] 테스트 돌려줘`나 `myrepo: 테스트 돌려줘`처럼 별칭을 붙여 보냅니다. 별칭이 없는 메시지는
   `defaults.project`의 프로젝트에서 실행됩니다. 등록된 목록은 `!projects`로 봅니다.

## 설정

`~/.config/slack-agent-bridge/config.json` ([config.example.json](config.example.json) 참고). 비밀값은 들어가지
않습니다. 모르는 키가 있으면 오류입니다.

- `projects`: 별칭마다 작업 디렉터리 하나. 경로는 **심볼릭 링크를 거치지 않는 실제 경로**여야 합니다
  (`allowWrite`의 경로도 같습니다).
  - `network.allowedDomains`: 명령이 묻지 않고 접속할 수 있는 호스트
  - `allowWrite`: 패키지 캐시처럼 명령과 편집 도구가 추가로 쓸 수 있는 디렉터리
  - `secretNames`: 어디에 있든 읽지 못하게 할 파일 이름. 적지 않으면 `.env`와 `.env.*`입니다. 적으면 그 목록이
    기본값을 **대신**하므로, `.env`를 계속 보호하려면 목록에 함께 넣습니다.
  - `instructions`: 프로젝트의 `CLAUDE.md`(없으면 `AGENTS.md`)와 그 안에서 `@경로`로 끌어오는 파일을 에이전트
    지침에 넣을지
- `agents.claude`: Bedrock 모델(추론 프로파일) ID, 리전, 추론 강도(`low` `medium` `high` `xhigh` `max`).
- `limits`: 동시에 도는 작업 수(적지 않으면 메모리에 따라 1~4), 유휴 종료 시간, 승인 알림·만료 시간, 턴 제한
  시간, 하루 토큰 한도. 한도가 찬 날에는 새 작업을 시작하지 않고 받은 메시지를 보관해 두었다가, 한도가 풀린 뒤
  `계속` 버튼으로 이어갑니다. 하루는 UTC 기준이고(한국 시간 오전 9시에 바뀝니다), 캐시에서 읽은 입력 토큰은
  1/10로 셉니다.

비밀값은 `slack.env`(Slack 토큰)와 `agent.env`(Bedrock 키)에 따로 둡니다([agent.example.env](agent.example.env)
참고). 두 파일은 본인만 읽을 수 있어야 하며(`chmod 600`), 그렇지 않으면 브리지가 시작을 거부합니다.
`agent.env`에 Slack 토큰이나 `GH_TOKEN`, `ANTHROPIC_API_KEY` 같은 다른 자격증명이 들어 있으면 에이전트를 시작하지
않습니다.

## 운영

```sh
node src/cli.ts service status    # stop, start, restart, uninstall
node src/cli.ts doctor
node src/cli.ts version
node src/cli.ts help
```

- 로그: `~/.local/state/slack-agent-bridge/logs/bridge.log` (비밀값은 가려서 기록합니다). 로그를 열기도 전에
  시작이 실패하면 같은 디렉터리의 `daemon.err.log`에 남습니다.
- 상태: `~/.local/state/slack-agent-bridge/state.json`, 그리고 데몬이 도는 동안의 `health.json`
- 릴리스: `~/.local/share/slack-agent-bridge/releases/<커밋>`, 현재 릴리스는 `current` 링크
- 작업 사본에서 바로 서비스를 돌려 보려면 `service install --dev`를 씁니다. 그 상태에서는 `deploy`가 거절합니다.
  되돌릴 때는 릴리스가 이미 있으면 `service install`, 없으면 `service uninstall` → `deploy` → `service install`
  순서입니다.

브리지가 다시 시작되면 진행 중이던 작업의 스레드에 작업이 중단됐다는 안내와 `계속` 버튼이 올라옵니다. 소유자
DM에도 시작 알림이 옵니다(10분에 한 번까지, 그 머신의 봇에게 DM을 보낸 적이 있을 때).

## 알아 둘 것

- Slack 계정이 곧 이 머신에서 코드를 실행할 권한입니다. 소유자 계정에 2단계 인증을 쓰고, 워크스페이스에
  다른 사람을 두지 않는 것을 권합니다.
- 에이전트는 소유자의 OS 계정으로 실행됩니다. 샌드박스는 셸 명령을 감쌉니다. "샌드박스 밖 실행"을 승인하면
  그 명령은 계정 권한 전체를 갖습니다(카드에 경고가 표시됩니다).
- 샌드박스 안의 명령도 보호 경로가 아닌 파일은 작업 디렉터리 밖이라도 읽을 수 있고, 자동 모드에서는 그런
  명령을 묻지 않습니다. 에이전트에 보이면 안 되는 파일이 있는 계정이라면 승인 모드로 쓰거나, 데몬을 전용 OS
  계정으로 돌리세요.
- 실행 관련 파일을 지키는 범위는 두 가지입니다.
  - 편집 도구는 어느 깊이에 있든 다음을 고칠 때 어떤 모드에서도 묻습니다: `.git` 안의 파일, `.claude`, `.codex`,
    `.husky`, `.github/workflows`, `.mcp.json`, `.envrc`, `.vscode/tasks.json`, `CLAUDE.md`, `CLAUDE.local.md`,
    `AGENTS.md`.
  - 샌드박스 안의 명령은 macOS에서 다음을 고칠 수 없습니다: 작업 디렉터리 최상위의 `.claude`, `.codex`, `.husky`,
    `.github/workflows`, `.envrc`, `CLAUDE.md`, `CLAUDE.local.md`, `AGENTS.md`, 그리고 Claude Code가 스스로 막는
    `.git/hooks`, `.git/config`, `.gitmodules`, `.mcp.json`, `.vscode`, `.idea`와 셸 설정 파일.
  - 자동 모드의 명령이 고칠 수 있는 것: 하위 디렉터리에 있는 `CLAUDE.md` 같은 이름(위에서 브리지가 최상위만 막는
    것들), `CLAUDE.md`가 `@경로`로 끌어오는 파일, 서브모듈 저장소의 훅과 설정(`.git/modules` 아래), git 훅
    디렉터리를 `core.hooksPath`로 `.git/hooks`·`.husky` 밖에 둔 저장소의 그 디렉터리, `allowWrite` 디렉터리 안의
    같은 이름 파일. Linux에서는 브리지가 막는 이름들도 아직 막지 않습니다([docs/linux.md](docs/linux.md)).
- 위 파일들을 바꿔야 하는 git 명령(다른 브랜치로 체크아웃, pull, merge, rebase, stash 적용)은 샌드박스 안에서는 그
  파일만 그대로 둔 채 다른 파일을 바꿉니다. 체크아웃은 그대로 끝까지 가고, 나머지는 중간에 실패합니다. 같은 명령을
  샌드박스 밖에서 다시 실행해도 마저 끝나지 않으므로, 그런 명령은 처음부터 샌드박스 밖 실행으로 승인해야 합니다.
  같은 이유로 `.github`가 없는 프로젝트에서는 명령이 `.github` 디렉터리를 만들 수 없습니다(편집 도구로 만들거나
  샌드박스 밖 실행을 승인).
- 에이전트가 읽은 내용은 Slack에 게시될 수 있고 Slack 서버에 남습니다.
- 하루 토큰 한도는 추정치입니다. AWS 쪽 예산 경보를 함께 두는 것을 권합니다.
- 설계가 기대는 동작은 실제 바이너리로 측정해 [docs/probes.md](docs/probes.md)에 기록했습니다.

## 개발

TypeScript를 빌드 없이 그대로 실행합니다.

```sh
npm ci
git config core.hooksPath .githooks
npm run verify   # 린트, 타입 검사, 개인정보 검사, 테스트
```

기여 규칙은 [AGENTS.md](AGENTS.md)에 있습니다. 머신별 설정과 비밀값은 저장소 밖
(`~/.config/slack-agent-bridge/`)에 두며 저장소에는 커밋하지 않습니다.

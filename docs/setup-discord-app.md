# Discord 봇 만들기 (머신마다 한 번)

> **실험 단계입니다.** Discord 쪽은 문서를 근거로 만들고 테스트용 가짜 Discord로만 검증했습니다. 실제 Discord에서
> 확인한 결과는 아직 [probes.md](probes.md)에 없습니다. 확인이 끝나면 이 문구를 지웁니다.

머신 하나에 Discord 애플리케이션(봇) 하나가 필요합니다. 한 머신은 Slack이나 Discord 하나로 설정하거나, 둘을 함께
설정할 수 있습니다(함께 쓰는 방법은 [README](../README.md)의 "Slack과 Discord를 한 머신에서 함께 쓰기").

## 준비할 것

- **본인만 있는 Discord 서버.** 아무도 초대하지 않습니다. 이 서버에 글을 쓸 수 있는 계정이 곧 머신에서 코드를
  실행할 수 있는 계정이므로, 계정에 2단계 인증을 켭니다.
- **머신마다 텍스트 채널 하나.** 그 채널이 이 머신의 대화창이 됩니다(비공개 채널이라면 봇을 그 채널에 추가).

## 애플리케이션 만들기

<https://discord.com/developers/applications> 에서 **New Application**으로 머신마다 하나씩 만듭니다.

1. **General Information**: `Interactions Endpoint URL`은 비워 둡니다. 값이 있으면 버튼을 눌러도 브리지에 전해지지
   않습니다.
2. **Installation**: `Install Link`를 `None`으로 바꿉니다(이렇게 해야 다음 단계에서 Public Bot을 끌 수 있습니다).
3. **Bot**:
   - `Public Bot`을 끕니다. 켜 두면 누구나 이 봇을 자기 서버에 추가할 수 있습니다.
   - `Requires OAuth2 Code Grant`는 꺼 둡니다.
   - Privileged Gateway Intents에서 **`Message Content Intent`만** 켭니다. 꺼져 있으면 봇이 글의 내용을 읽지 못합니다.
   - `Reset Token`을 눌러 토큰을 복사합니다. 한 번만 보입니다.

## 서버에 추가하기

`init --discord`가 봇이 아직 어느 서버에도 없으면 아래 모양의 주소를 보여 줍니다. 브라우저에서 열어 본인 서버를
고릅니다. `<Application ID>`는 General Information에 있습니다.

```text
https://discord.com/oauth2/authorize?client_id=<Application ID>&scope=bot&permissions=309237746752
```

권한은 일곱 가지입니다.

| 권한                     | 쓰는 곳                               |
| ------------------------ | ------------------------------------- |
| View Channels            | 머신의 채널을 읽습니다                |
| Send Messages            | 채널에 시작 알림 등을 씁니다          |
| Create Public Threads    | 글마다 작업 스레드를 엽니다           |
| Send Messages in Threads | 스레드에 답합니다                     |
| Add Reactions            | 받은 글에 👀를 답니다                 |
| Read Message History     | 반응을 달고 스레드를 엽니다           |
| Attach Files             | 긴 답변과 승인 상세를 파일로 올립니다 |

`Embed Links`와 `Administrator`는 주지 않습니다. `Embed Links`가 없으면 에이전트가 쓴 주소를 Discord가 미리보기를
만들려고 가져가는 일이 없습니다.

## 설정하기

저장소를 클론한 디렉터리에서:

```sh
node src/cli.ts init --discord
```

묻는 순서는 이렇습니다.

1. **머신 이름.**
2. **봇 토큰.** 입력해도 화면에 보이지 않습니다. Discord에 확인한 뒤, 토큰이 거절됐거나 `Message Content Intent`가
   꺼져 있거나 `Interactions Endpoint URL`이 설정돼 있으면 고칠 곳을 알려 주고 토큰을 다시 묻습니다.
3. **서버.** 봇이 서버 한 곳에 들어가 있으면 그대로 진행합니다. 없으면 위의 주소를 보여 주고 기다립니다. 여러 곳이면
   번호와 함께 목록을 보여 주고 번호로 고르게 한 뒤, 고른 서버를 `이 머신이 쓸 서버: <이름>` 한 줄로 보여 줍니다(봇은
   본인 서버 한 곳에만 두는 것이 맞습니다). 목록이 화면에 나오기 전에 미리 쳐 둔 번호는 받지 않고 다시 묻습니다.
4. **페어링.** 화면에 나온 여섯 자리 코드를 **이 머신의 채널로 쓸 텍스트 채널에** 씁니다. 코드만, 채널에 바로
   씁니다(스레드 안이나 DM이 아닙니다). 그 글을 쓴 계정이 소유자가 되고, 그 채널이 머신의 채널이 됩니다. 누가
   썼는지 보여 주고, 맞으면 **그때 화면에 나온 세 자리 확인 번호**를 입력하게 합니다(아니면 `n`). 미리 쳐 둔
   입력으로는 확인되지 않습니다. 5분 안에 코드가 오지 않으면 끝납니다.
5. **확인.** 봇이 코드 글에 👀를 달고, 그 글에 `머신 연결`이라는 스레드를 열어 한 줄을 씁니다. 권한이 빠져 있으면
   어떤 권한인지 알려 주고 끝납니다(설정 파일은 쓰지 않습니다).
6. **Bedrock 키·리전·모델, 첫 프로젝트.** Slack으로 설정할 때와 같습니다.

끝나면 `~/.config/slack-agent-bridge/`에 `config.json`, `discord.env`, `agent.env`가 생깁니다(본인만 읽을 수 있는
권한). 이어서 `doctor` → `deploy` → `service install` 순서는 Slack과 같습니다.

- 다시 설정하려면 `init --discord --force`를 씁니다(데몬이 돌고 있으면 먼저 `service stop`). Discord로만 설정된 머신은
  머신 이름부터 처음처럼 다시 묻고, 새 설정에 없는 이전 항목을 한 줄로 알려 줍니다. 토큰은 실행할 때마다 다시
  묻습니다. 잃어버렸으면 `Reset Token`으로 새로 받습니다. 끝나면 `doctor` → `service start`입니다(릴리스와 서비스가
  이미 있는 머신에서는 `init`이 안내하는 `deploy`, `service install`은 하지 않아도 됩니다).
- Discord로만 설정된 머신에서 `--discord` 없이 `init`을 하면 Discord는 그대로 두고 Slack을 더합니다. `init --force`는
  아무것도 바꾸지 않고, `--force` 없이 실행하라고 알려 줍니다.
- Slack으로만 설정된 머신에서 `init --discord`를 하면 Discord를 **더합니다**. 머신 이름과 6번(Bedrock, 프로젝트)은 묻지
  않고 2~5번만 거칩니다. 데몬을 먼저 멈추고(`service stop`), 끝나면 `doctor` → `service start`입니다. `--force`를
  붙이면 아무것도 바꾸지 않습니다. Slack 대신 Discord만 쓰려면 Discord를 더한 뒤 `init --remove`로 Slack을 뺍니다.
- Slack과 함께 쓰는 머신에서 `init --discord --force`는 Discord 설정만 다시 합니다(Slack 설정과 프로젝트는 그대로).
  Discord를 빼려면 `init --discord --remove`를 씁니다.
- `config.json`이 있는데 설정으로 읽을 수 없으면 어느 머신에서든 아무것도 바꾸지 않고, `doctor`로 원인을 확인해 고친
  뒤 다시 실행하라고 알려 줍니다([README](../README.md)의 "`config.json`을 읽을 수 없을 때").
- 실패하거나 중간에 그만둔 실행은 설정 파일을 쓰지 않습니다(마지막에 파일을 쓰다 실패한 드문 경우에는 `init`이
  무엇이 쓰였는지 알려 줍니다). 다만 확인 단계에서 단 반응이나 스레드는 서버에 남을 수 있고, 다음 실행은 새 코드를
  다시 써야 합니다.
- 페어링까지 간 실행은 Discord가 하루 1,000번 허용하는 접속 시작을 한 번 씁니다. 그 전에 끝난 실행(데몬이나 릴리스
  때문에 거절된 실행, 이미 설정된 머신, 읽을 수 없는 `config.json`, Slack으로만 설정된 머신에서의 `--force`,
  `--remove`)은 쓰지 않습니다.

## 직접 파일을 만들 때

`~/.config/slack-agent-bridge/discord.env`([discord.example.env](../discord.example.env) 참고)는 편집기로 만들고
권한을 `600`으로 둡니다.

```
DISCORD_BOT_TOKEN=...
```

`config.json`에는 `slack` 대신 `discord` 항목을 둡니다(Slack과 함께 쓰는 머신에서는 `slack` 항목 옆에 둡니다). 네 값
모두 Discord의 ID입니다(개발자 모드를 켜면 서버,
채널, 사용자를 길게 눌러 복사할 수 있고, 애플리케이션 ID는 General Information에 있습니다).

```json
"discord": {
  "guildId": "100000000000000001",
  "channelId": "100000000000000002",
  "ownerUserId": "100000000000000003",
  "applicationId": "100000000000000004"
}
```

## 토큰이 노출되거나 거절됐을 때

토큰은 저장소에 커밋하지 않습니다. 노출됐다면 `Reset Token`으로 재발급하고 파일을 고칩니다. 브리지는 토큰이
거절되면 원인을 남기고 멈췄다가, 파일을 고치면 서비스 관리자의 재시작으로 스스로 올라옵니다. Slack과 함께 쓰는
머신에서는 멈추지 않고 Slack으로 계속 돌며, 파일을 고치면 재시작 없이 데몬의 다음 시도(길어도 5분 뒤)에 Discord에
다시 연결합니다. 실제 Discord가 토큰을 리셋할 때 열려 있던 접속을 바로 끊는지는 아직 확인하지 않았습니다: 파일을
고치고 5분이 지나도 Discord에서 답이 없으면 `service restart`를 합니다.

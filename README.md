# slack-agent-bridge

Slack 스레드를 같은 머신에서 도는 Claude Code / Codex CLI 세션에 연결하는 작은 데몬입니다.

- 머신마다 데몬 하나와 Slack 앱(봇) 하나. 중앙 서버가 없고, Socket Mode라 열어야 할 포트도 없습니다.
- 스레드 하나가 작업 하나입니다. 읽기와 검색은 자동이고, 파일 수정과 명령 실행은 스레드마다
  `승인`과 `자동`을 언제든 바꿀 수 있습니다.
- 두 에이전트 모두 Amazon Bedrock 자격증명으로 동작합니다.
- 봇 세션은 개인 에이전트 설정과 분리된 전용 프로파일로 실행됩니다.

> 개발 초기 단계입니다. 아직 실행 가능한 릴리스가 없습니다.

## 개발

Node 26 이상이 필요합니다. TypeScript를 빌드 없이 그대로 실행합니다.

```sh
npm ci
git config core.hooksPath .githooks
npm run verify   # 린트, 타입 검사, 개인정보 검사, 테스트
```

기여 규칙은 [AGENTS.md](AGENTS.md)에 있습니다. 머신별 설정과 비밀값은 저장소 밖
(`~/.config/slack-agent-bridge/`)에 두며 저장소에는 커밋하지 않습니다.

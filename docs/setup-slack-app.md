# Slack 앱 만들기 (머신마다 한 번)

머신 하나에 Slack 앱(봇) 하나가 필요합니다. 무료 플랜은 워크스페이스당 앱 10개까지입니다.
개발·테스트용 앱을 따로 하나 두는 것을 권합니다. 같은 토큰으로 프로세스를 둘 띄우면 Slack이
이벤트를 둘 중 한쪽에만 보내기 때문입니다.

1. <https://api.slack.com/apps> 에서 **Create New App → From a manifest**를 고르고 워크스페이스를 선택합니다.
2. [`manifest/slack-app.json`](../manifest/slack-app.json) 내용을 붙여 넣고, 붙여 넣은 글에서 두 곳의 `machine-name`을
   머신 이름으로 바꿉니다. 저장소의 파일은 고치지 않습니다(작업 사본에 변경이 있으면 `deploy`가 거절합니다).
   앱 이름(`name`)은 35자, 봇 표시 이름(`display_name`)은 80자까지입니다. Slack은 표시 이름에서 봇의 사용자 이름을
   만들면서 21자에서 자르므로, `agent-`를 포함해 21자를 넘는 이름은 줄여 쓰는 편이 알아보기 쉽습니다.
3. **Install to Workspace**로 설치한 뒤 **OAuth & Permissions**에서 Bot User OAuth Token(`xoxb-`로 시작)을 확인합니다.
4. **Basic Information → App-Level Tokens → Generate Token and Scopes**에서 `connections:write` 범위로
   토큰(`xapp-`로 시작)을 만듭니다.
5. 그 머신에서 `node src/cli.ts init`을 실행하면 두 토큰을 묻고(입력은 화면에 보이지 않습니다)
   `~/.config/slack-agent-bridge/slack.env`에 저장합니다. 직접 만들 때는 셸 히스토리에 남지 않도록
   `export`나 `echo` 대신 편집기로 작성하고 권한을 `600`으로 둡니다.

   ```
   SLACK_BOT_TOKEN=...
   SLACK_APP_TOKEN=...
   ```

6. Slack의 **앱** 목록에서 봇을 열어 메시지 탭에 입력창이 보이는지 확인합니다.

토큰은 저장소에 커밋하지 않습니다. 토큰이 노출됐다면 앱 설정에서 재발급하고 파일을 고칩니다.

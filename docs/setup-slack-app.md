# Slack 앱 만들기 (머신마다 한 번)

머신 하나에 Slack 앱(봇) 하나가 필요합니다. 무료 플랜은 워크스페이스당 앱 10개까지입니다.
개발·테스트용 앱을 따로 하나 두는 것을 권합니다. 같은 토큰으로 프로세스를 둘 띄우면 Slack이
이벤트를 둘 중 한쪽에만 보내기 때문입니다.

1. <https://api.slack.com/apps> 에서 **Create New App → From a manifest**를 고르고 워크스페이스를 선택합니다.
2. [`manifest/slack-app.json`](../manifest/slack-app.json) 내용을 붙여 넣습니다. 두 곳의 `machine-name`을
   머신 이름으로 바꿉니다. 봇 표시 이름(`display_name`)은 21자 이하여야 합니다.
3. **Install to Workspace**로 설치한 뒤 **OAuth & Permissions**에서 Bot User OAuth Token(`xoxb-`로 시작)을 확인합니다.
4. **Basic Information → App-Level Tokens → Generate Token and Scopes**에서 `connections:write` 범위로
   토큰(`xapp-`로 시작)을 만듭니다.
5. 두 토큰을 그 머신의 `~/.config/slack-agent-bridge/slack.env`에 저장하고 권한을 `600`으로 둡니다.
   셸 히스토리에 남지 않도록 `export`나 `echo` 대신 편집기로 작성합니다.

   ```
   SLACK_BOT_TOKEN=...
   SLACK_APP_TOKEN=...
   ```

6. Slack의 **앱** 목록에서 봇을 열어 메시지 탭에 입력창이 보이는지 확인합니다.

토큰은 저장소에 커밋하지 않습니다. 토큰이 노출됐다면 앱 설정에서 재발급하고 파일을 고칩니다.

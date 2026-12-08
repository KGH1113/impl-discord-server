# IMPL_ Discord 서버

IMPL_ 커뮤니티에서 Arlo Bot에게 온 질문을 Pickle 작업으로 넘기고, 답변을 원래 Discord 대화에 게시하는 Bun·TypeScript·Elysia 서비스다. 운영자 공지와 공개 포럼 검색도 제공한다.

## 질문 하나가 처리되는 과정

운영자는 Arlo가 듣는 공개 도움 포럼이나 일반 채널에서 `@Arlo 앞으로 기술 용어는 요청받았을 때만 써줘`처럼 답변 지침을 남길 수 있다. 본인이 쓴 답변에 Discord의 **답장**으로 `@Arlo 이거 기억해놔`라고 쓰면 그 원문을 저장한다. 별도 메시지로 같은 요청을 할 때는 바로 앞 메시지도 운영자 본인이 쓴 글이어야 한다. 저장된 지시에는 📌가 붙는다. 홈서버가 운영자 계정과 원문을 확인해 별도 SQLite 테이블에 기록하며, 지원 질문의 30일 정리와 서비스 재시작 뒤에도 지침이 유지된다. 같은 주제를 정정할 때는 새 지침을 보내면 작업자가 최신 지침을 우선한다.

1. Discord Gateway에서 지정한 채널의 봇 멘션과 도움 포럼의 새 게시물을 받는다. 공개 도움 글에서는 Arlo 답변에 Discord의 **답장**을 사용하면 멘션을 다시 입력하지 않아도 대화가 이어진다. 한 사용자가 연달아 질문해도 각 메시지를 SQLite에 한 번씩 접수한다.
2. Pickle 작업자가 5분마다 `GET /pending`을 조회한다. 작업자는 질문을 처리하기 직전에 `POST /processing`으로 맡는다. 동시에 최대 3건을 맡을 수 있고, 작업자가 응답하기 전에 중단되면 10분 뒤 다른 실행이 이어받는다.
3. 작업자가 `POST /reply`로 답변하면 봇이 원래 메시지에 답글을 게시한다. 성공 응답의 `message_url`은 Discord가 반환한 메시지 ID에서 만든다.
4. 작업자가 Pickle 개인 대화에 요약과 링크를 보낸 뒤 `POST /ack`로 기록한다. 재시작 시에는 `GET /unreported`에서 미보고 건을 가져온다. **폴링할 때는 대기 질문과 미보고 건을 모두 확인한다.** Discord 게시와 Pickle 알림은 서로 다른 작업이다. 같은 접수 번호로 알림을 중복 제거하고, 수신 사실을 실제로 확인한 뒤 승인해야 한다.

통합 도움 포럼 ID는 `DISCORD_HELP_FORUM_IDS`에, 이전 보관 포럼 ID는 `DISCORD_HELP_FORUM_ID`에 둔다. 통합 포럼에서 **게시물에 태그 필요**를 켜고, TUFReplay, Element, EnhancedCountdown, TUFHelperLite, TUFExtension, web-adofai 제품 태그를 둔다. 일반 회원은 새 글에 해당 제품을 선택한다. 이전 글에는 제품 태그가 없어도 답장을 이어갈 수 있다.

Arlo는 선택된 제품을 `help_topics`에 전달한다. 한 제품만 선택하면 `product`에도 이름을 넣는다. 기존 `Element 버그` 같은 조합 태그에서는 문의 종류도 함께 전달한다. 이전 제품별 포럼을 병행할 때에는 상위 카테고리 이름을 사용한다. `scope=help`는 등록한 공개 도움 포럼을 함께 검색하고 결과에 원문 포럼 ID(`forum_id`)를 포함한다.

## 기본 멤버 역할

`DISCORD_MEMBER_ROLE_ID`에 권한이 없는 `Member` 역할의 ID를 설정하고 Server Members Intent를 켠다. 봇은 자기 역할보다 아래에 있는 이 역할을 다른 역할이 없는 일반 회원에게 부여한다. 멤버 심사가 끝나야 하며 타임아웃 중인 계정은 건너뛴다. 서버에 다시 연결되면 누락된 가입을 확인한다. 역할은 채널별 권한 설정, 별도 표시, 전체 멘션을 사용하지 않아야 한다.

## 공개 입장·퇴장 카드

Discord Developer Portal에서 Server Members Intent를 켜고 `DISCORD_MEMBER_JOIN_CHANNEL_ID`에는 입장 채널, `DISCORD_MEMBER_LEAVE_CHANNEL_ID`에는 퇴장 채널의 ID를 설정한다. 두 ID는 서로 다른 공개 텍스트 채널을 가리켜야 한다. 해당 서버의 @everyone이 두 채널과 메시지 기록을 볼 수 있어야 하며 봇에는 메시지 보내기와 링크 임베드 권한이 필요하다. Discord 자체 환영 메시지를 사용하던 서버는 시스템 메시지 설정에서 새 멤버 환영을 꺼서 중복을 방지할 수 있다.

카드는 멘션 알림 없이 프로필 사진, 표시 이름, 계정 생성 시각, 서버 가입 시각과 입장·퇴장 당시 서버 인원(봇 포함)을 보여 준다. 퇴장 카드는 릴레이가 이벤트를 받은 시각을 표시한다. Discord가 가입 시각을 제공하지 않으면 확인 불가로 표시한다. 입장 카드의 초대자는 단일 초대의 사용 횟수가 한 번 증가한 경우에만 추정으로 표시한다. 여러 명이 동시에 입장하거나 초대 정보가 불완전하면 확인 불가로 표시한다.

입장·퇴장 채널을 따로 설정하면 각 이벤트의 카드가 지정된 채널에 한 번 게시된다. 분리 설정을 비워 둔 기존 배포는 `DISCORD_MEMBER_ACTIVITY_CHANNEL_ID`에 두 카드를 함께 게시한다. `DISCORD_JOIN_LOG_CHANNEL_ID`만 사용하는 배포는 운영자 전용 채널에 입장 카드만 게시한다.

## 관리자용 서버 로그

`DISCORD_SERVER_LOG_CHANNEL_ID`에 관리자 전용 텍스트 채널 ID를 설정한다. 봇에는 감사 로그 보기, 해당 채널에서 메시지 보내기와 링크 임베드 권한이 필요하다. 채널에서 @everyone의 채널 보기를 명시적으로 거부하고 서버 소유자, 관리자, Arlo만 열람할 수 있게 한다. Arlo는 게시할 때마다 채널 권한을 확인한다.

연결 중에는 멤버 제재, 역할·채널·서버 설정 변경 등 Discord 감사 이벤트를 기록한다. 감사 카드에는 작업 종류와 시각, Discord가 제공한 실행자·대상 ID, 감사 항목 번호가 들어간다.

서버 메시지의 전송·수정·삭제와 음성 채널의 입장·퇴장·이동도 기록한다. 메시지 본문을 수신하려면 Discord Developer Portal에서 Message Content Intent를 활성화한다. 수정 카드에는 확인 가능한 전후 내용이, 삭제 카드에는 마지막으로 확인한 내용이 표시된다. 첨부는 파일 이름으로 표시한다. DM과 서버 로그 채널 자체는 수집 대상에서 제외한다. 음성 기록에는 멤버와 채널 정보만 담는다.

홈서버는 수정·삭제 내용을 대조하기 위해 릴레이 데이터베이스 옆의 `discord-message-snapshots.sqlite`에 최근 메시지를 최대 7일·10,000개 보관한다. 이 기간은 홈서버의 원문 대조용 저장소에 적용된다. Discord에 이미 게시한 로그 카드는 서버 관리자가 관리한다.

## HTTP 계약

디스코드 원문에는 👀 접수, ⏳ 답변 작성 중, ✅ 답변 게시, 🙋 운영자 호출, 🔄 게시 재시도를 표시한다. 봇에는 질문 채널의 **반응 추가**와 **메시지 기록 읽기** 권한이 필요하다. 운영용 Pickle 작업 지침은 [pickle-worker.md](docs/pickle-worker.md)에 있다. 독립적으로 발급한 작업자 키의 SHA-256을 홈서버의 `PICKLE_WORKER_SHA256`에 설정한다. 키를 폐기할 때는 이 값을 제거하고 컨테이너를 다시 생성한다.

HTTP 조립은 `src/app.ts`, 실행·종료 처리는 `src/index.ts`, 환경 설정은 `src/config/env.ts`에 있다. 기능별 라우트와 서비스는 `src/modules`에, Discord Gateway 연동은 `src/integrations/discord`에 둔다.

`GITHUB_RELEASE_SECRET`과 Discord 릴리즈 대상 채널을 설정하면 `POST /github/releases`가 활성화된다. 이 경로는 원문 요청 본문의 GitHub 서명을 별도로 검증한다. 나머지 비공개 경로에는 아래 Bearer 인증이 적용된다. GitHub 릴리즈 기록은 릴레이 DB와 같은 디렉터리의 `github-releases.sqlite`에 저장한다.

인증은 `Authorization: Bearer <credential>`을 사용한다. 일반 작업자와 운영자 자격증명은 각각 별도로 생성한다. 운영자 자격증명은 운영자 전용 작업에서만 접근하도록 연결한다. API 서버는 이 자격증명의 소유를 운영자 권한으로 취급한다.

| 요청 | 권한 | 입력과 결과 |
|---|---|---|
| `GET /health`, `GET /ready` | 공개 | 프로세스 상태와 봇 연결 상태. 준비되지 않으면 `/ready`가 503을 반환한다. |
| `GET /pending?limit=3` | 작업자 | `requests[]`에 접수 번호, 질문, 작성자 ID, 원래 채널 또는 스레드 ID를 반환한다. |
| `GET /owner-guidance` | 작업자·운영자 | 검증된 운영 지침을 최신순으로 조회한다. 다음 페이지는 `owner_guidance_next_before` 값을 `before`로 전달한다. |
| `POST /processing` | 작업자 | `{"request_id":"<Discord 메시지 ID>"}`로 질문 처리를 시작한다. 이미 처리 중이거나 답변이 게시된 경우 409를 반환한다. |
| `POST /reply` | 작업자 | `{"request_id":"<Discord 메시지 ID>","answer":"답변","escalate":false}` → `{"message_url":"…"}`. 답변은 최대 2,000자다. `escalate:true`이면 지정된 운영자 한 명만 호출한다. |
| `GET /unreported?limit=20` | 작업자 | `receipts[]`에서 답변, 질문, Discord 게시 링크를 복구한다. |
| `POST /ack` | 작업자 | `{"request_id":"<Discord 메시지 ID>"}`. 이미 기록한 승인을 반복할 수 있다. |
| `GET /search?scope=help&q=검색어` | 작업자·운영자 | 공개 도움 포럼에서 본문과 원문 링크를 찾는다. `scope=qna`는 공개 Q&A의 질문 제목과 운영자의 답변 본문을 검색해 운영자가 직접 작성한 답변과 그 링크를 반환한다. |
| `POST /announce` | 운영자 | `{"request_id":"<고유 키 8~64자>","text":"공지","role_id":"<선택한 역할 ID>"}`. 지정된 공지 채널에만 게시하며 구독 역할 하나를 선택할 수 있다. 키로는 영문·숫자·하이픈·밑줄을 쓴다. |
| `POST /announcement-drafts` | 작업자 | Pickle 개인 채팅에서 요청한 공지를 준비한다. `request_id`, `text`와 선택 항목 `product`(구독 역할 이름)를 받는다. 운영자의 Discord DM에 본문과 호출할 역할, 게시·취소 버튼이 표시된다. |
| `GET /announcement-drafts?request_id=…` | 작업자 | 해당 초안의 상태와 만료 시각을 반환한다. 게시됐다면 Discord 공지 링크가 포함된다. |

일반 답변은 역할이나 `@everyone`을 호출할 수 없다. 공지용 역할 ID는 서버 설정의 허용 목록에서 검사한다. 답변 생성에 사용하는 GitHub 자격증명과 Pickle의 개인 대화는 중계 서버에서 관리하지 않는다. 공개 답변 작업에는 공개 저장소만 읽을 수 있는 별도 실행 환경을 사용한다.

### Pickle에서 공지하기

Pickle 개인 채팅에서 “TUFReplay 구독자에게 수동 업데이트 방법을 공지해 줘”처럼 요청할 수 있다. Arlo Bot이 보낸 Discord DM에서 본문과 역할을 확인하고 게시하면 공지 채널에 올라간다. 역할을 생략하면 역할 멘션 없이 게시한다. 자유 알림에는 `IMPL Pings`를 선택한다. 승인 대기 시간은 24시간이다.

### GitHub 릴리즈 알림

공개 저장소의 GitHub **Settings → Webhooks**에서 `https://discord.impl1113.dev/github/releases`를 사용한다. 콘텐츠 형식은 `application/json`, 이벤트는 **Releases**, 서명 키는 홈서버의 `GITHUB_RELEASE_SECRET`과 동일하게 설정하고 TLS 검증을 켠다. 저장소 이름과 숫자 ID를 확인한 뒤 정식 릴리즈를 해당 제품의 채널에 게시하고 제품 역할 하나를 호출한다.

제품별 목적지는 홈서버의 `DISCORD_RELEASE_DESTINATIONS_JSON`(릴리즈)과 `DISCORD_ACTIVITY_DESTINATIONS_JSON`(개발 활동)에서 각각 설정한다. 각 값은 공개 저장소 다섯 곳의 전체 이름을 키로 쓰는 한 줄 JSON이다. 예를 들어 `"KGH1113/TUFReplay":{"channelId":"<채널 ID>","webhookUrl":"<그 채널의 Discord 웹훅 URL>"}` 형태로 `KGH1113/Element`, `KGH1113/enhanced-countdown`, `KGH1113/TUFHelperLite`, `T21C/TUFExtension`까지 함께 지정한다. URL은 홈서버 시크릿 파일에만 저장한다. 해당 종류의 JSON을 비워 두면 기존 단일 채널 설정인 `DISCORD_RELEASE_WEBHOOK_URL` 또는 `DISCORD_ACTIVITY_WEBHOOK_URL`을 사용한다. 각 저장소에서 GitHub Ping을 보내면 그 저장소에 설정한 Discord 채널 ID까지 검증할 수 있다.

GitHub의 **Recent Deliveries**에서 `ping`의 HTTP 200은 요청 서명, 저장소 식별, SQLite 접근, Discord 목적지 채널 확인을 뜻한다. 새 릴리즈의 HTTP 202는 요청 접수이며, 실제 게시 결과는 `github-releases.sqlite`의 `github_releases`에 기록된다. `sent` 행의 `message_id`로 Discord 게시물을 확인할 수 있다. 전환 전에 이미 배포한 버전은 이력이므로 메시지 ID가 비어 있을 수 있다.

동일한 저장소와 릴리즈 ID는 한 번만 게시한다. Discord가 속도 제한을 반환하면 서버가 지정된 시간 뒤에 재시도한다. 전송 중 연결이 끊어져 결과를 알 수 없으면 `unconfirmed`로 남긴다. 이 경우 실제 릴리즈 채널을 먼저 확인한다. GitHub에서 수신 자체가 실패한 이벤트는 원인을 해결한 다음 **Recent Deliveries → Redeliver**로 다시 보낼 수 있다.

### GitHub 개발 활동 피드

공개 저장소의 개발 활동은 `POST /github/activity`에서 수신한다. GitHub의 **Issues** 및 **Pull requests** 이벤트를 JSON으로 보내고, 홈서버에 별도 서명 키 `GITHUB_ACTIVITY_SECRET`과 활동 피드 목적지를 설정한다. 위 저장소 5곳의 이슈 개설·종료와 병합된 PR을 해당 저장소의 활동 채널에 게시한다. 링크에는 저장소와 항목 번호가 들어가고, 사용자·역할 멘션은 모두 비활성화한다. 활동 피드의 수신 및 게시 기록은 별도 파일 `github-activity.sqlite`에 보관한다.

### 재시도와 검색 범위

- 응답이 끊기면 **같은 접수 번호·답변·운영자 호출 여부**로 다시 요청한다. 이미 게시된 경우 같은 링크를 반환한다. `answer_to_retry`가 있으면 저장된 본문과 `escalate`를 그대로 사용한다.
- 전송 결과가 불명확하면 봇이 원래 채널의 최근 메시지 최대 1,000개에서 자체 게시 증거를 확인한다. 확인할 수 없으면 409와 함께 멈춘다. 이런 경우 운영자가 원문에서 게시 여부를 확인한다. 새 접수 번호로 같은 공지를 다시 보내면 구독자가 두 번 호출될 수 있다.
- 429는 호출 제한, 503은 일시적인 연결 또는 서비스 오류다. 클라이언트는 지연 후 재시도하고, `Retry-After`가 있으면 따른다. 401 또는 403은 자격증명과 채널 권한을 확인한다.
- 검색은 공개 포럼의 활성 스레드와 최근 보관 스레드 100개를 대상으로 최대 10건을 반환한다. 범위가 잘리면 `partial:true`다. 삭제된 자료를 장기 색인하지 않는다.
- 받은 질문은 재시작 후에도 남는다. 프로세스가 완전히 꺼져 있던 동안의 Discord 질문은 소급 수집하지 않는다. 보고 승인 후 30일이 지난 질문의 본문·답변·작성자 정보는 정리하고 재시도 식별 정보와 게시 링크는 유지한다.

## 로컬 실행

`.env.example`을 기준으로 환경을 준비한다. 자동 도움 포럼 접수에는 Discord Developer Portal의 **Message Content Intent**와 채널·스레드 읽기, 메시지 기록 읽기, 답글 게시, 링크 임베드 권한이 필요하다. 역할 핑은 선택한 역할의 호출 권한도 확인한다.

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun start
```

실제 질문을 처리하는 Gateway 리스너는 봇 계정당 이 서비스 한 인스턴스만 실행한다. 단위 테스트는 외부 Discord 게시나 개인 메시지 발송 없이 수행한다.

## 배포와 운영

PR에서는 GitHub Actions가 고정된 Bun 버전으로 타입 검사와 테스트를 수행하고 Linux amd64 Docker 이미지를 빌드한다. `main`에 푸시되면 같은 검사를 통과한 이미지와 활성화 스크립트를 묶어 체크섬을 검증하고, 임시 Tailscale 러너에서 SSH로 홈서버에 전달한다. 레지스트리 자격증명은 필요 없다. 홈서버에서는 이미지 ID와 커밋을 검사하고, 이전 서비스를 멈추고 SQLite를 백업한 뒤 새 컨테이너를 시작한다. 준비 상태 확인에 실패하면 이전 릴리즈를 다시 시작한다.

GitHub의 `production` 배포에 사용할 러너는 tailnet에서 `tag:gh-runner`로 가입하고 `kgh@kgh`로 Tailscale SSH를 사용할 수 있어야 한다. GitHub CLI가 요청할 때 값을 입력한다.

```sh
gh secret set TS_OAUTH_CLIENT_ID --repo KGH1113/impl-discord-server
gh secret set TS_OAUTH_SECRET --repo KGH1113/impl-discord-server
gh secret list --repo KGH1113/impl-discord-server
```

실제 Discord 토큰과 릴레이 자격증명은 홈서버의 `~/.config/arlo-relay/service.env`에 보관한다(모드 0600). GitHub에는 러너 접속에 필요한 시크릿만 둔다. 컨테이너가 재배포되어도 데이터는 `~/.local/state/arlo-relay`에 남는다. 배포 중 생성한 SQLite 백업은 `~/.local/share/arlo-relay/backups`에 보관된다. 백업에도 질문이 포함되므로 원본 데이터의 보관 기간과 함께 관리한다.

```sh
# GitHub에서 빌드 및 배포 확인
gh run list --repo KGH1113/impl-discord-server --workflow relay.yml
# 홈서버에서 상태, 최근 로그, Discord 준비 상태 확인
systemctl --user status arlo-relay
journalctl --user -u arlo-relay -n 50 --no-pager
curl -fsS http://127.0.0.1:4328/ready
```

운영 호스트는 `discord.impl1113.dev`다. 공개 경로는 Cloudflare Tunnel → Nginx(`127.0.0.1:8080`) → 컨테이너(`127.0.0.1:4328`) 순서다. 최초 한 번 홈서버에서 라우팅을 연결한다. 이후 앱 배포는 Nginx와 공용 터널을 재시작하지 않는다.

```sh
RELAY_HOSTNAME=discord.impl1113.dev
sudo python3 ~/.local/share/arlo-relay/current/deploy/install-routing.py --hostname "$RELAY_HOSTNAME"
cloudflared tunnel route dns impl1113-home "$RELAY_HOSTNAME"
curl -fsS "https://$RELAY_HOSTNAME/ready"
```

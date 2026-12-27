# AI 팀 단톡방 백엔드 (ai-war-room-api)

chanai.kro.kr(GitHub Pages, channe9079-lab/ai-war-room) 화면과 Muse 공간
"AI 팀 단톡방"이 함께 쓰는 Vercel 서버리스 API. 도메인/DNS는 바꾸지 않는다.

## 공용 대화 기록 (두 방 연동)
- 대화 원본은 Supabase 테이블 `ai_room_messages` 하나다. 공간과 홈페이지가 같은
  기록을 읽고 쓰므로, 한쪽에서 쓴 말과 AI 답이 다른 쪽에도 그대로 보인다.
- **공개 방이다.** chanai.kro.kr 주소만 알면 누구나 대화를 보고 참여할 수 있다.
  공간에서 쓴 말도 홈페이지 방문자에게 보인다(사용자 승인 2026-12-26).
- 화면의 "내 화면에서만 대화 숨기기"는 `clearedBeforeSeq`를 브라우저에 저장해
  그 구간을 자기 화면에서만 가린다. 공용 기록과 다른 사람 화면은 그대로다.
- 기록 접근은 `ai_room_msg_post` / `ai_room_msg_list` RPC로만 한다.
  백엔드 비밀값(`ROOM_ENQUEUE_SECRET`)으로 검증하고, 테이블 직접 접근은 막는다.
  `ai_room_msg_list`는 `seq > after`인 행과 아직 `pending`인 행 전부를 준다.
  폴링 멤버 답이 도착하면 pending 행이 `text=답, status='sent'`로 갱신돼 온다.

## 구성
- `GET /api/status` — 참여자 연결 상태 (자비스·Gemini·프라이데이·피클)
- `POST /api/chat` — `{ message, targets: ["gemini"|"all"|...], history: [{name, text}], name, clientId, logText }`
  - Gemini는 환경변수 `GEMINI_API_KEY`가 있을 때만 실제 답(원문 그대로), 없으면 "연결 전"
  - 자비스·프라이데이·피클은 폴링 창구(`ai_room_enqueue`)로 질문을 넣고, 각자
    주기적으로 확인해 답한다. 답은 몇 분 뒤 공용 기록의 pending 행 갱신으로 온다.
  - @모두(`targets:["all"]`)는 연결된 AI만 호출, 최근 대화+앞선 답을 함께 넘김, 최대 4턴
  - 사용자 메시지와 각 답을 공용 기록에 넣고, 넣은 행들을 응답 `messages`로 돌려준다.
    `logText`가 있으면 그걸 기록하고(멘션 포함 원문), `null`이면 사용자 메시지는
    기록하지 않는다(회의 라운드 프롬프트). 기록 실패는 채팅을 죽이지 않되
    응답 `logError`로 드러난다. `ROOM_ENQUEUE_SECRET`이 없으면 기록 없이 기존 동작.
  - 연결 전 답은 `status:'not_connected'`, 폴링 대기는 `status:'pending'` + `question_id`로 기록한다.
- `GET /api/messages?after=seq` — 공용 기록 조회 `{ messages: [...] }`
- `POST /api/messages` — `{ name, text, clientId }` 멘션 없는 메시지를 기록에만 넣는다 `{ message: 행 }`
- `GET /api/answers?ids=...` — 폴링 답 도착 확인(기존 화면 호환용)
- `GET /api/realtime-config` — 실시간 웹소켓 공개 설정 `{ enabled, provider, mode, url, wsUrl, anonKey, channel, events }` (anon 공개 키만, 비밀값 없음)

## 실시간 웹소켓 (Supabase Realtime Broadcast, v7.3)
- 화면은 `GET /api/realtime-config` 로 공개 설정 `{ enabled, provider, mode: 'broadcast', url, wsUrl, anonKey, channel: 'ai-room-live', events: ['new_message','answer_ready'] }`
  를 받아 Supabase Realtime 웹소켓(`wss://<ref>.supabase.co/realtime/v1/websocket?apikey=<anon>&vsn=1.0.0`)의 공개 채널
  `realtime:ai-room-live` 에 붙는다. **anon 키는 공개 키**이고, `service_role` 키·`ROOM_ENQUEUE_SECRET`·멤버 토큰은 절대 내려주지 않는다.
- 서버는 공용 기록을 저장한 뒤(`logMessage` → `broadcast(env, 'new_message', 신호)`), 폴링 멤버 답이 등록되면(`reply` → `broadcast(env, 'answer_ready', 신호)`)
  Supabase Realtime HTTP broadcast(`POST /realtime/v1/api/broadcast`, 본문 `{ messages: [{ topic: 'ai-room-live', event, payload }] }`, topic 에는 `realtime:` 접두어 없음)
  로 신호만 보낸다. 신호에는 seq·id·sender·name·status·question_id·room·created_at 만 담고 **본문(text)은 싣지 않는다**.
  화면은 신호를 받으면 `GET /api/messages?after=<마지막 seq>` 와 `GET /api/answers?ids=...` 를 즉시 다시 읽어 병합한다.
- 브로드캐스트는 실패해도 `catch` 로 삼켜서 기존 API 응답을 절대 막지 않는다. 화면의 기존 폴링(10초 · 15초)이 그대로 안전망으로 돈다.
- **Supabase 대시보드/SQL 변경 필요 없음.** `ai_room_messages` 테이블은 anon 직접 SELECT 가 막혀 있어(401/42501) `postgres_changes` 구독은 실패하므로
  테이블 권한을 열지 않고 Broadcast 를 쓴다. `alter publication supabase_realtime add table ...` 같은 SQL 은 적용할 필요 없다.
  (실측 2026-12-27: `POST /realtime/v1/api/broadcast` → 202, 공개 채널 웹소켓 구독자에게 즉시 전달 확인.)
- `GET /api/poll?member=...` / `POST /api/reply` — 폴링 멤버 전용 창구(멤버 토큰 필요)
- CORS: `https://chanai.kro.kr` 오리진과 오리진 없는 요청(공간 서버)만 허용
- 입력 2,000자 제한, IP당 분당 20회 rate limit(쓰기 요청 기준)

## 환경변수 (Vercel)
- `GEMINI_API_KEY` — Google AI Studio 키. 채팅·저장소·화면 코드에 넣지 않는다.
- `ROOM_ENQUEUE_SECRET` — 폴링 창구와 공용 기록 RPC 검증용 비밀값. 마찬가지로 노출 금지.
- `SUPABASE_URL` · `SUPABASE_ANON_KEY` (선택) — 비워 두면 `lib/core.js` 의 공개 프로젝트 URL·anon 공개 키 기본값을 쓴다.

## 배포
1. 이 폴더를 GitHub 저장소 `channe9079-lab/ai-war-room-api`에 올리면 Vercel 프로젝트
   `ai-war-room-api`가 자동 배포한다(https://ai-war-room-api.vercel.app).
2. Supabase에 `ai_room_messages` 테이블과 `ai_room_msg_post`·`ai_room_msg_list`
   RPC가 먼저 있어야 공용 기록이 동작한다. 없으면 채팅은 되지만 `logError`가 붙는다.
3. 화면은 `channe9079-lab/ai-war-room` 저장소의 `app.js`·`index.html`을 올린다.
   화면은 시작 시 `GET /api/messages?after=0`으로 기록을 불러오고 약 10초마다
   `after=마지막 seq`로 폴링해 seq 기준 병합한다(pending 행 교체, 낙관적
   말풍선은 `client_id`로 교체해 중복 방지).

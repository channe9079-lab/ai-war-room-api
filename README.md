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
- `GET /api/poll?member=...` / `POST /api/reply` — 폴링 멤버 전용 창구(멤버 토큰 필요)
- CORS: `https://chanai.kro.kr` 오리진과 오리진 없는 요청(공간 서버)만 허용
- 입력 2,000자 제한, IP당 분당 20회 rate limit(쓰기 요청 기준)

## 환경변수 (Vercel)
- `GEMINI_API_KEY` — Google AI Studio 키. 채팅·저장소·화면 코드에 넣지 않는다.
- `ROOM_ENQUEUE_SECRET` — 폴링 창구와 공용 기록 RPC 검증용 비밀값. 마찬가지로 노출 금지.

## 배포
1. 이 폴더를 GitHub 저장소 `channe9079-lab/ai-war-room-api`에 올리면 Vercel 프로젝트
   `ai-war-room-api`가 자동 배포한다(https://ai-war-room-api.vercel.app).
2. Supabase에 `ai_room_messages` 테이블과 `ai_room_msg_post`·`ai_room_msg_list`
   RPC가 먼저 있어야 공용 기록이 동작한다. 없으면 채팅은 되지만 `logError`가 붙는다.
3. 화면은 `channe9079-lab/ai-war-room` 저장소의 `app.js`·`index.html`을 올린다.
   화면은 시작 시 `GET /api/messages?after=0`으로 기록을 불러오고 약 10초마다
   `after=마지막 seq`로 폴링해 seq 기준 병합한다(pending 행 교체, 낙관적
   말풍선은 `client_id`로 교체해 중복 방지).

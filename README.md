# AI 팀 단톡방 백엔드 (ai-war-room-api)

chanai.kro.kr(GitHub Pages, channe9079-lab/ai-war-room) 화면이 호출하는 Vercel 서버리스 API.
도메인/DNS는 바꾸지 않는다.

## 구성
- `GET /api/status` — 참여자 연결 상태 (자비스·Gemini·프라이데이·피클)
- `POST /api/chat` — `{ message, targets: ["gemini"|"all"|...], history: [{name, text}] }`
  - Gemini는 환경변수 `GEMINI_API_KEY`가 있을 때만 실제 답(원문 그대로), 없으면 "연결 전"
  - 자비스·프라이데이·피클은 외부 API가 없어 항상 "연결 전" (답을 지어내지 않음)
  - @모두(`targets:["all"]`)는 연결된 AI만 호출, 최근 대화+앞선 답을 함께 넘김, 최대 4턴
- CORS: `https://chanai.kro.kr` 오리진만 허용
- 입력 2,000자 제한, IP당 분당 20회 rate limit
- 대화 저장은 하지 않음(화면 localStorage 유지). 서버 저장이 필요해지면 Supabase 별도 프로젝트+RLS를 제안할 것 — 씬업 프로젝트에 테이블을 만들지 않는다.

## 배포 (사용자 계정 필요)
1. Vercel에 이 폴더를 새 프로젝트 `ai-war-room-api`로 배포 (GitHub 저장소로 올린 뒤 Import 하거나 Vercel CLI)
2. 프로젝트 환경변수에 `GEMINI_API_KEY` 추가 (Google AI Studio 무료 키). 키는 채팅·저장소·화면 코드에 넣지 않는다.
3. 배포 주소(예: https://ai-war-room-api.vercel.app)를 화면 코드의 API_BASE에 넣는다.

## 화면(ai-war-room 저장소) 연결 패치 요지
- 기존 데모 시뮬레이션과 브라우저 localStorage BYOK 키 방식을 제거하고, 아래처럼 백엔드만 호출한다.
- 상태 표시는 `/api/status` 결과로, 답 표시는 `/api/chat`의 replies를 이름 붙여 원문 그대로.

```js
const API_BASE = 'https://ai-war-room-api.vercel.app'; // 배포 후 실제 주소로 교체
async function askBackend(message, targets, history) {
  const r = await fetch(API_BASE + '/api/chat', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, targets, history }),
  });
  if (!r.ok) throw new Error('백엔드 HTTP ' + r.status);
  return r.json(); // { replies: [{id,name,status,text}], members }
}
```

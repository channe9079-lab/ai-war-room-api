# Cloudflare Workers 배포 가이드 (ai-war-room-api)

`channe9079-lab/ai-war-room-api`를 Vercel 서버리스에서 **Cloudflare Workers(무료 플랜)**로
옮기기 위한 포팅이다. Vercel 판(`api/*.js`, `lib/core.js`, `vercel.json`)은 그대로 남아 있어
같은 저장소에서 두 런타임을 나란히 쓸 수 있고, 문제가 생기면 프론트의 주소만 되돌리면 된다.

## 추가된 파일 (`cloudflare-worker` 브랜치)

| 파일 | 역할 |
| --- | --- |
| `worker.js` | Workers ES module 엔트리(`export default { fetch }`). `core.js` 로직을 그대로 재사용해 기존 9개 API와 같은 경로·헤더·응답 코드로 동작한다. `upload` 만 `Buffer` 대신 `atob` + `Uint8Array` 로 디코딩한다. |
| `wrangler.toml` | `name = "ai-war-room-api"`, `main = "worker.js"`, `compatibility_date = "2026-12-01"`, `compatibility_flags = ["nodejs_compat"]`. **비밀값 없음.** |
| `test/worker.test.mjs` | `node --test test/worker.test.mjs` 로 도는 단위 테스트 13개(OPTIONS, status, realtime-config, 404, 403, 405, poll/reply/send ACAO `*`, mock fetch `GET/POST /api/messages`, rate limit 429, upload, 잘못된 JSON 400). |
| `CLOUDFLARE.md` | 이 문서. |

기존 `lib/core.js`·`api/*.js`·`vercel.json`·`package.json` 은 수정하지 않았다
(`package.json` 에 `"type": "module"` 을 넣으면 Vercel 의 CommonJS 핸들러가 깨지므로 그대로 둔다).

### 엔드포인트 대응 (Vercel → Workers)

| 경로 | 메서드 | CORS | 비고 |
| --- | --- | --- | --- |
| `/api/status` | 모든 메서드(OPTIONS 204) | chanai 오리진/오리진 없음만 | 기존처럼 메서드 제한 없음 |
| `/api/realtime-config` | GET | 〃 | 공개 URL·anon 공개 키만 |
| `/api/answers` | GET `?ids=` | 〃 | |
| `/api/chat` | POST | 〃 | IP rate limit |
| `/api/messages` | GET `?after=` / POST | 〃 | POST 만 IP rate limit |
| `/api/upload` | POST | 〃 | IP rate limit, 50MB 상한 |
| `/api/poll` | GET `?member=` | `*` | `x-room-token` 인증 |
| `/api/reply` | POST | `*` | `x-room-token` 인증 |
| `/api/send` | POST | `*` | `x-room-token` 인증 |

- CORS 허용 헤더는 실제로 쓰는 `Content-Type, x-room-token` 을 모두 넣었다.
- IP rate limit 키는 `cf-connecting-ip` → `x-forwarded-for` 첫 값 → `unknown` 순.
- 허용 오리진은 기존과 같이 `https://chanai.kro.kr` 하나다(workers.dev 주소나 커스텀 도메인으로
  API 를 열어도 화면 오리진은 그대로 `chanai.kro.kr` 이라 수정이 필요 없다).

## 1. Secret 등록 (필수 2개 + 선택 3개)

비밀값은 저장소·`wrangler.toml`·문서 어디에도 적지 않는다. Cloudflare 대시보드 또는
`wrangler secret put` 으로만 넣는다.

| 이름 | 필수 | 설명 |
| --- | --- | --- |
| `GEMINI_API_KEY` | 필수 | Google AI Studio 키. 없으면 Gemini 가 "연결 전"으로 표시된다. |
| `ROOM_ENQUEUE_SECRET` | 필수 | 공용 기록 RPC·폴링 창구 검증 비밀값. 없으면 기록이 비고 `logError` 가 붙는다. |
| `SUPABASE_URL` | 선택 | 비우면 `lib/core.js` 의 공개 프로젝트 URL 기본값. |
| `SUPABASE_ANON_KEY` | 선택 | 비우면 `lib/core.js` 의 anon 공개 키 기본값. (`service_role` 키는 절대 넣지 않는다.) |
| `GEMINI_MODEL` | 선택 | 없으면 `gemini-3.5-flash-lite` → `gemini-3.8-flash` 순으로 시도. |

CLI 로 넣는 예(값을 프롬프트에 붙여넣게 된다):

```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put ROOM_ENQUEUE_SECRET
# 선택: npx wrangler secret put GEMINI_MODEL
```

대시보드 경로: Workers & Pages → `ai-war-room-api` → Settings → Variables and Secrets →
Add → Type: **Secret** → 이름/값 입력 → Deploy(또는 저장 후 재배포).

## 2. 배포 방법 (둘 중 하나)

### A. 대시보드 Git 연결 (자동 배포)

1. Cloudflare 대시보드 → **Workers & Pages → Create → Import a repository** →
   `channe9079-lab/ai-war-room-api` 선택.
2. 프로젝트 이름 `ai-war-room-api`, 프로덕션 브랜치는 `cloudflare-worker`(검토 후 `main` 으로
   합치면 `main` 으로 바꾸면 된다). Build command 는 비워 두거나 `npx wrangler deploy`
   (Workers Builds 가 `wrangler.toml` 을 보고 자동으로 잡는다). Root directory `/`.
3. 배포가 끝나면 Settings → Domains & Routes 에서 **workers.dev** 라우트를 켜서 주소를 확인한다:
   `https://ai-war-room-api.<계정-서브도메인>.workers.dev`
4. 위 1번의 Secret 을 등록하고 다시 배포(Deployments → 최신 → Retry, 또는 빈 커밋 푸시).

### B. 로컬에서 wrangler 로 직접 배포

```bash
npx wrangler login          # 브라우저 인증 1회
npx wrangler deploy         # worker.js + wrangler.toml 로 번들·업로드
npx wrangler tail           # 배포 후 실시간 로그
```

- 배포 전 확인: `npx wrangler deploy --dry-run --outdir dist` (번들만 만들고 업로드 안 함).
  이 저장소에서 이미 실행해 성공을 확인했다(Total Upload 31.18 KiB, esbuild 가 `lib/core.js`
  CommonJS 를 정상 번들).
- 로컬 미리보기: `npx wrangler dev` — 단 Secret 은 `wrangler dev` 프롬프트 또는
  `.dev.vars`(Git 에 올리지 말 것)로 넣는다.

### 배포 후 스모크 체크

```bash
curl -s https://ai-war-room-api.<서브도메인>.workers.dev/api/status
curl -s -H "Origin: https://chanai.kro.kr" -i -X OPTIONS https://ai-war-room-api.<서브도메인>.workers.dev/api/messages
curl -s https://ai-war-room-api.<서브도메인>.workers.dev/api/realtime-config
```

`/api/status` 가 `members` 4명을 주고, `GEMINI_API_KEY`·`ROOM_ENQUEUE_SECRET` 을 넣었다면
Gemini·피클·프라이데이·자비스가 `연결됨` 으로 나와야 한다.

## 3. 프론트(`channe9079-lab/ai-war-room`) API 주소 교체 위치

조사 결과(2026-12-31, `origin/main` 커밋 `9fef800` v7.4.1 기준) Vercel 주소가 하드코딩된 곳은
**한 군데**다. (이 작업에서는 아직 수정·푸시하지 않았다.)

| 파일 | 줄 | 현재 내용 |
| --- | --- | --- |
| `app.js` | **22** | `var API_BASE = 'https://ai-war-room-api.vercel.app';` |
| `README.md` | 69 | 업로드 API 설명 문구 안의 `https://ai-war-room-api.vercel.app/api/upload` (문서) |

`app.js` 의 나머지 API 호출(93·187·763·790·817·900·2653·2853·4165행)은 모두
`API_BASE + '/api/...'` 형태라 **22행 한 줄만** Workers 주소로 바꾸면 된다.
`index.html`·`sw.js` 에는 API 주소가 없다.

```js
// app.js 22행
var API_BASE = 'https://ai-war-room-api.<계정-서브도메인>.workers.dev';
```

바꾼 뒤 `sw.js` 캐시 버전을 올려 배포하면 화면이 곧바로 새 주소를 쓴다. Vercel 판은 남아 있으니
문제가 생기면 22행을 되돌리면 즉시 롤백된다.

## 4. 주의사항

### Supabase Egress — 유예 2027-01-02 (최우선)

- 2026-12-31 06:08 Supabase 메일: `channe9079-lab's Org` Egress **12.14 GB / 5.5 GB** 초과,
  유예기간이 **2027-01-02**까지로 줄었고 미조치 시 프로젝트가 **402 로 중지**된다.
- **Cloudflare 로 옮겨도 Supabase Egress 는 줄지 않는다.** Workers 는 Vercel 쪽 전송량
  (Fast Origin/Data Transfer) 쿼터를 피하는 것이고, `/api/messages` 조회와 RPC 쓰기는 그대로
  Supabase 에서 나간다. 실제 주범은 `after=0` 대용량 초기 조회(약 442KB)와 잦은 폴링이다.
- 대응: 프론트 v7.4.1 의 `lastSeq` 캐시(최근 150개만 재사용)가 이미 `after=0` 반복을 줄였는지
  확인하고, 열린 탭·외부 폴링(피클 5분 감시 등)이 `after=0` 을 다시 부르지 않는지 점검한다.
  실시간 웹소켓 신호(`new_message`/`answer_ready`) 후 즉시 재조회 구조는 유지한다.
- 402 중지 전에 Supabase Usage 대시보드를 확인하고, 필요하면 Pro 플랜($25/월) 또는 폴링 주기
  완화를 사용자·자비스가 결정해야 한다. 이 저장소의 코드만으로는 Egress 를 줄일 수 없다.

### Cloudflare Workers 무료 플랜 한도

- 요청 수 **100,000회/일**, CPU 시간 **10ms/요청**, 요청 본문 최대 **100MB**, 메모리 **128MB**.
  초과 시 429/1102 등으로 거절된다(유료 Workers Paid $5/월은 1,000만 요청·30초 CPU).
- Gemini 호출·Supabase 대기는 I/O 라 CPU 를 거의 쓰지 않지만, **업로드 base64 디코딩은 CPU 를
  쓴다**(50MB 파일은 `atob`+복사로 10ms 를 넘길 수 있다). 큰 파일은 20~25MB 이하로 줄이는 것을
  권장하며, 코드의 50MB 상한은 Vercel 판과 맞춘 값이다. Vercel 처럼 `/api/upload` 만 본문
  한도를 따로 늘리는 설정은 Workers 에 없으므로, 100MB 를 넘는 요청은 Worker 에 닿기 전에
  Cloudflare 가 413 으로 끊는다. `worker.js` 는 base64 길이로 원본 바이트를 먼저 어림해
  한도 초과 파일을 디코딩 전에 413(`파일은 50MB까지 올릴 수 있어요.`)으로 거절한다.
- IP rate limit(`lib/core.js` 의 `hits` Map, 분당 20회)은 **Worker 인스턴스(아이솔레이트) 단위
  메모리**다. Vercel 인스턴스 단위와 같은 한계로, 인스턴스가 여러 개 뜨면 실제 허용량은 그보다
  커질 수 있다. 정확한 전역 제한이 필요하면 Durable Objects나 KV/Rate Limiting 바인딩으로
  옮겨야 한다(현재 범위 밖).
- Times/Date.now 는 Workers 에서 I/O 시점에 갱신된다. `rateLimited` 의 60초 창 계산에 문제 없다.

### 기타

- `wrangler.toml` 의 `compatibility_date = "2026-12-01"` 은 배포 시점의 wrangler 가 지원하는
  날짜인지 확인한다(미래 날짜면 wrangler 가 경고/거절할 수 있다 — 그때는 오늘 날짜로 낮춘다).
- Supabase Realtime Broadcast 공개 채널(`ai-room-live`)과 anon 공개 키는 Vercel 판과 동일하게
  동작한다. RPC·Storage(`ai-room-files`) 설정은 Supabase 쪽 변경이 필요 없다.
- 채팅 응답(스트리밍 아님)은 Gemini 호출이 끝날 때까지 기다린다. Workers 무료의 CPU 10ms 는
  대기 시간을 포함하지 않으므로 보통 문제없지만, 아주 느린 응답(수십 초)은 클라이언트 타임아웃을
  확인한다.

# NOAHSOFT Code Remote Control — 프로토콜 (v1)

원격 기기(브라우저 PWA 또는 다른 클라이언트)가 사용자 PC·개발 서버에서 실행 중인 `cvp` 세션을 Relay를 거쳐 실시간으로 제어하는 프로토콜이에요. 모델 호출과 명령 실행은 **호스트에서만** 일어나요. Relay는 인증된 연결을 묶어 주고 암호문 프레임을 전달하기만 해요.

```
[Remote Web / Client] ──wss──▶ [Relay] ◀──wss── [Host: cvp remote-control | cvp --remote]
          └──────────── 종단간 암호화 채널(Relay는 열 수 없음) ────────────┘
```

- 소스: `src/remote/shared/protocol.ts`(스키마), `channel.ts`(핸드셰이크·암호 채널), `client.ts`(클라이언트), `src/remote/relay.ts`, `src/remote/host/*`
- 버전: `PROTOCOL_VERSION = 1`, `PROTOCOL_MIN_VERSION = 1`, `RELAY_VERSION = 1`

## 1. 계층

| 계층 | 내용 | 누가 볼 수 있나 |
|---|---|---|
| Relay 봉투 | `auth`, `challenge`, `ready`, `frame`, `host_status`, `revoked`, `error` 등 JSON | Relay |
| 채널 프레임 | `hs1`/`hs2`(세션 핸드셰이크), `pair1`/`pair2`(페어링), `msg`(암호문), `err` | Relay는 형식만, `msg` 내용은 못 봄 |
| 애플리케이션 메시지 | `req`/`res`/`event` (복호화 후) | 기기와 호스트만 |

모든 입력은 zod `strictObject` 스키마로 검증해요. 모르는 필드, 길이 초과, 모르는 메서드는 거부해요(`bad_request`, `unknown_method`). 프레임 최대 1.5M자, 프롬프트 최대 100,000자예요. 프롬프트·Steer 본문에는 탭·줄바꿈 외의 제어 문자를 넣을 수 없어요(터미널 입력 정리 과정에서 슬래시 명령으로 바뀌는 것을 막기 위함). 호스트가 보내는 메시지는 평문 1MB 이하로 제한하고, 넘는 응답은 `busy` 오류로, 넘는 이벤트는 같은 `seq`의 짧은 안내로 바꿔요.

## 2. Relay 연결

1. WebSocket `wss://<relay>/v1/connect` (브라우저는 같은 Origin 또는 `CVP_RELAY_ALLOWED_ORIGINS`에 있는 Origin만 허용)
2. 10초 안에 `{"t":"auth","v":1,"role":"host|device|pairing","token":"<계정 토큰>","hostId":"<uuid>","deviceId":"<uuid>?"}`
   - 토큰은 Relay의 `AccountVerifier`가 검증해요. 운영에서는 NS Account 계정 연결로 Relay가 발급한 access 토큰(`cvpr.`, 15분)이나 NS Account 어댑터를, 개발에서는 개발용 HMAC 토큰을 써요.
   - `host`: 처음 접속한 계정에 `hostId`가 묶여요. 다른 계정은 같은 `hostId`로 등록할 수 없어요.
   - `device`: 같은 계정·같은 호스트에 등록되고 폐기되지 않은 `deviceId`여야 해요. Relay가 `challenge`(nonce)를 보내면 기기 신원 키로 `transcript('cvp-relay/challenge', nonce, deviceId, hostId)`에 서명해 `challenge_response`로 답해요.
   - `pairing`: 등록 전 기기. 120초, 프레임 8개로 제한돼요.
3. `ready` 수신 뒤 `{"t":"frame","data":"<채널 프레임 JSON>"}`만 주고받아요. 호스트는 `to`(연결 ID)를 붙여 보내요.
4. 호스트 전용: `register_device`(페어링 성공 후 기기 공개키 등록), `revoke_device`, `disconnect`.

Relay는 연결 수(계정별·전체, 인증 전 연결 포함), 초당 메시지 수(토큰 버킷), 계정당 호스트 수(기본 50), 호스트당 등록 기기 수(기본 200)를 제한하고 하트비트로 끊긴 연결을 정리해요. 계정 토큰은 연결할 때 검증해요(이미 열린 연결은 토큰 만료로 끊지 않음). 거부되면 `{"t":"error","code":"unauthorized"}` 후 연결을 닫고, 클라이언트는 갱신 지점(호스트: 토큰 공급 모듈, 기기: `refreshToken`)이 있으면 새 토큰으로 다시 연결해요. 주소별 인증 전 연결 수 제한은 기본으로 꺼져 있고, 클라이언트가 Relay에 직접 연결하는 배포에서만 `CVP_RELAY_MAX_PENDING_PER_ADDRESS`로 켜요(리버스 프록시 뒤에서는 모든 클라이언트가 같은 주소로 보이기 때문). 공급자 자격 증명(Anthropic API Key, GCP WIF 관련 환경 변수 등)은 Relay 프로세스 시작 시 환경에서 제거돼요(`scrubProviderSecrets`).

### NS Account 로그인 엔드포인트 (계정 연결 Relay)

| 경로 | 설명 |
|---|---|
| `GET /v1/auth/config` | `{"login":true}`. 계정 연결이 없는 Relay는 404 |
| `GET /v1/auth/login` | 서명된 1회용 `cvp_login_<state 일부>` 쿠키(httpOnly, Lax, 10분)를 심고 NS Account `GET /account-links/authorize?service&redirect_uri&state`로 302. `state`는 발급 시각과 쿠키 nonce 해시를 HMAC으로 묶은 값(191자 이하)이고 Relay는 따로 저장하지 않아요. `CVP_NS_ACCOUNT_PKCE=1`이면 `code_challenge`(S256)와 `code_challenge_method=S256`도 붙여요(verifier는 Relay 키와 `state`로 계산). CLI는 `?client=cli&redirect_uri=http://127.0.0.1:<port>/callback&code_challenge=<S256>&state=<cli state>`를 붙여요(`127.0.0.1`·`[::1]`, 포트, `/callback` 경로만 허용) |
| `GET /v1/auth/callback` | `state`와 `cvp_login` 쿠키가 모두 맞아야 해요(1회용). NS Account `POST /internal/account-links/exchange`(`X-Service-Key`, PKCE가 켜져 있으면 `codeVerifier` 포함)로 `userId`를 받아요. 브라우저: `cvp_refresh` 쿠키를 심고 `/#login=ok`로 302. CLI: 계정을 보여 주는 확인 페이지(200)를 응답하고, 사용자가 "계속"을 누르면 5분짜리 1회용 code를 붙인 loopback 주소로 이동해요. 거부·실패는 `/#login=denied` / `/#login=failed` 또는 `?error=` |
| `POST /v1/auth/token` | CLI 전용(Origin 헤더가 있으면 403). `{"code","code_verifier"}` → `{accessToken, expiresAt, accountId, refreshToken, refreshExpiresAt}` |
| `POST /v1/auth/refresh` | 브라우저: 같은 출처의 Origin과 `cvp_refresh` 쿠키 → `{accessToken, expiresAt, accountId}` + 회전된 쿠키. CLI: Origin 없이 `{"refreshToken"}` → 새 refreshToken 포함. 브라우저 로그인의 토큰은 쿠키로만, CLI 로그인의 토큰은 본문으로만 받아요. 회전 직후 30초 안에 이전 토큰이 오면 같은 다음 토큰을 다시 줘요. 로그인 거부는 401(쿠키는 지우지 않아요. 다른 탭의 늦은 요청이 새 쿠키를 지우지 않도록), 저장 실패 같은 서버 오류는 500(이때 로그인은 유지돼요). Origin은 Relay 공개 URL과 스킴·호스트·포트가 모두 같아야 해요 |
| `POST /v1/auth/logout` | 그 로그인(갱신 토큰 계열)을 해제해요. 204 |

모든 응답은 `cache-control: no-store`예요. 요청 본문은 JSON, 4KB 이하만 받아요. 로그아웃하거나 재사용이 탐지된 로그인의 access 토큰은 다음 연결부터 거부돼요.

종료 코드: `4001` 인증 실패, `4002` 페어링 시간 초과, `4003` 호스트 연결 교체, `4004` 호스트가 연결 종료, `4005` 기기 폐기, `4006` 페어링 프레임 한도, `4008` 속도 제한.

## 3. 페어링 (기기 등록)

호스트에서 `cvp remote-control`(기기가 없으면 자동) 또는 `/remote pair`를 실행하면 1회용 링크가 나와요.

```
https://<relay>/#pair=<base64url(JSON {v,r,h,n,c,f,x,t?})>
```

| 필드 | 의미 |
|---|---|
| `r` | Relay 주소 |
| `h`, `n` | 호스트 ID, 호스트 이름 |
| `c` | 128비트 1회용 페어링 코드 (Relay로 전송되지 않음: URL fragment) |
| `f` | 호스트 신원 키 지문(SHA-256 앞 32자) — 기기가 고정(pinning) |
| `x` | 만료 시각(기본 10분) |
| `t` | **개발 모드에서만** 포함되는 개발용 계정 토큰. 운영에서는 기기가 NS Account로 로그인해 토큰을 얻어요 |

절차:
1. 기기: P-256 신원 키(브라우저는 추출 불가 `CryptoKey`, IndexedDB 보관)와 임시 ECDH 키 생성 → `pair1 {devicePub, eph, nonce, ts, name, mac, sig}`
   - `mac = HMAC(HKDF(code, hostId), transcript(pair1 필드))` — 코드를 모르면 만들 수 없어요.
   - `sig` = 기기 신원 키 서명.
2. 호스트: 유효한(미사용·미만료) 제안 중 `mac`이 맞는 것을 찾고, 서명·시각(±120초)·nonce 재사용을 검사. 제안은 **즉시 사용 처리**(1회용). 대화형 터미널이면 기기 이름과 지문을 보여 주고 등록 여부를 물어요.
3. 호스트: `pair2 {hostPub, eph, nonce, sig}` — 기기는 `hostPub` 지문이 링크의 `f`와 같고 서명이 맞는지 확인해요(가짜 호스트 차단).
4. 양쪽이 ECDH + HKDF로 채널 키를 만들고, 호스트가 암호 채널로 `{type:'paired', deviceId, hostId, hostName, grant}`를 보내요. 호스트는 Relay에 `register_device`를 보내요.

기기 권한(`grant`): `capabilities ⊆ {view, control, approve, admin}`, `sessions: '*' | [sessionId...]`. 기본값은 `view,control,approve` + 모든 세션. 링크 생성 시 `--grant view,approve` 처럼 좁힐 수 있어요.

## 4. 세션 핸드셰이크와 암호 채널

1. 기기 → 호스트 `hs1 {deviceId, eph, nonce, ts, sig}` — `sig`는 `transcript('cvp-remote/hs1', v, hostId, deviceId, eph, nonce, ts)`에 대한 기기 서명.
2. 호스트 검사: 프로토콜 버전, 시각 ±120초, 등록·미폐기 기기, 서명, nonce 재사용 금지, Relay가 알려 준 `deviceId`와 `hs1.deviceId` 일치.
3. 호스트 → 기기 `hs2 {hostId, eph, nonce, sig}` — 기기는 페어링 때 고정한 호스트 공개키로 검증.
4. 키: `ECDH(eph_d, eph_h)` → HKDF(salt = nonceD‖nonceH)로 방향별 AES-256-GCM 키(`d2h`, `h2d`).
5. `msg {n, ct}`: IV = 방향 바이트 + 8바이트 카운터, AAD = `cvp-remote/v1|binding|dir|n`. 수신 측은 **정확히 다음 카운터**만 받아요. 재전송·누락·순서 바뀜·변조가 하나라도 있으면 채널을 끊어요(`replay`/`tampered`). 연결마다 새 임시 키를 쓰므로 이전 연결의 프레임은 재생할 수 없어요.

## 5. 애플리케이션 메시지

요청: `{"type":"req","id":"<uuid>","ts":<ms>,"method":"…","params":{…}}`
응답: `{"type":"res","id":"…","ok":true,"result":…,"duplicate"?:true}` 또는 `{"ok":false,"error":{"code","message"}}`

- 첫 요청은 반드시 `hello {protocol, minProtocol, client}`. 버전이 맞지 않으면 `unsupported_version`.
- `ts`는 호스트 시각 ±10분 안이어야 해요.
- **중복 실행 방지**: 호스트는 기기별로 요청 ID를 10분간 기억해요. 같은 ID가 다시 오면 실행하지 않고 처음 결과를 `duplicate: true`로 돌려줘요. 클라이언트는 연결이 끊기면 응답을 못 받은 요청을 **같은 ID로** 다시 보내요. Web UI는 사용자 동작마다 ID를 고정하고, 시간 초과 시에도 ID를 유지해 재시도가 한 번만 실행되게 해요.
- 오류 코드: `bad_request`, `unknown_method`, `forbidden`, `not_found`, `conflict`, `expired`, `already_resolved`, `budget_exceeded`, `busy`, `unsupported_version`, `internal`, `policy`.

### 메서드

| 메서드 | 권한 | 설명 |
|---|---|---|
| `hello` | view | 버전 협상, 호스트 정보·인증 상태·세션 목록·기기 권한 |
| `host.info` | view | 위와 같음 |
| `host.emergencyStop {reason?}` | control | 모든 세션 중단, 대기 승인 전부 거부, 대기열 정지 |
| `sessions.list` | view | 볼 수 있는 세션 목록 |
| `sessions.create {title?, mode?, resume?, model?}` | control | 헤드리스 세션 생성. `mode`는 호스트 상한 이하, `model`은 호스트 모델만 |
| `sessions.close {sessionId}` | control | 세션 종료 |
| `session.subscribe {sessionId, epoch?, afterSeq?}` | view | 이벤트 구독 + 누락분 재전송 (아래) |
| `session.unsubscribe` / `session.state` | view | |
| `session.prompt {sessionId, text}` | control | 대기열에 추가. `/`로 시작하는 슬래시 명령은 거부(`policy`) |
| `session.steer {sessionId, text}` | control | 실행 중 턴에 Steer |
| `session.interrupt {sessionId}` | control | 현재 작업 중단 |
| `session.mode {sessionId, mode}` | control | **현재보다 낮은 모드로만** 변경 가능 |
| `session.queue.list/remove/move/clear/pause/resume` | view/control | 대기열 관리(터미널 연결 세션은 편집 불가) |
| `session.approvals` | view | 대기 중인 승인 |
| `approval.respond {sessionId, approvalId, nonce, decision: allow\|deny}` | approve | 1회 허용/거부만. "항상 허용"·모드 변경 없음 |
| `session.tasks` / `session.task {taskId}` / `session.task.stop` | view/control | 서브에이전트·백그라운드 작업 |
| `session.usage` | view | 토큰·예상 비용·예산 |
| `session.diff` / `session.turns` | view | 현재 Git diff, 턴별 명령 결과·변경 파일·패치 |
| `devices.list` / `devices.revoke {deviceId}` | admin + 모든 세션 | 기기 관리 |
| `audit.tail {limit?}` | admin + 모든 세션 | 감사 로그 |

권한 검사 순서: 스키마 → 기기 capability → 세션 범위(grant.sessions) → 세션 정책(호스트 권한 상한). 실패한 요청과 상태를 바꾸는 요청은 감사 로그에 남아요.

### 이벤트와 누락 복구

```
{"type":"event","scope":"session","sessionId","epoch","seq","ts","event":{kind…}}
{"type":"event","scope":"host","ts","event":{kind: sessions|auth|emergency_stop|device_revoked}}
```

- 세션마다 `epoch`(호스트 프로세스별 UUID)와 1부터 1씩 증가하는 `seq`가 있어요. 호스트는 최근 3,000개를 버퍼에 보관해요(텍스트 조각은 40ms 단위로 합침).
- 재연결 시 클라이언트는 `session.subscribe {epoch, afterSeq}`를 보내요. 버퍼 안이면 빠진 이벤트를 순서대로 받고, 아니면 `gap: true`와 함께 버퍼의 가장 오래된 이벤트부터 받아요(화면 재구성).
- 응답 하나에는 약 600KB까지만 담아요. 응답의 `seq`가 마지막으로 받은 이벤트보다 크면 클라이언트가 새 위치에서 다시 요청해 나머지를 받아요.
- `device_revoked` 호스트 이벤트는 해당 기기 자신과 모든 세션 권한이 있는 관리 기기에만 보내요.
- 실시간 이벤트에서 `seq`가 건너뛰면 클라이언트가 즉시 다시 구독해 빈틈을 채워요. 중복(`seq ≤ 마지막`)은 버려요.
- 세션 이벤트 종류: `turn_start`, `text`, `tool_use`, `tool_result`, `turn_end`(비용·명령 수·실패 수·변경 파일 수), `notice`, `permission`, `approval_requested`, `approval_resolved`, `queue`, `state`, `steer`, `budget_exceeded`, `error`.

### 권한 판단 표시 (확장 지점)

```ts
interface PermissionDecisionView {
  decision: 'ALLOW' | 'ASK' | 'DENY';
  engine: 'policy' | 'user' | 'auto' | string; // 'auto' = 향후 Context-Aware Auto Permission
  reasons: string[];
  rationale?: string;
}
```

원격 클라이언트는 이 값을 **표시만** 해요. 판단은 호스트의 기존 정책(`makeCanUseTool`)이 하고, 원격에서 계산하거나 완화하지 않아요. 향후 `auto` 엔진은 같은 구조로 `engine: 'auto'`와 `rationale`을 채우면 Web UI에 그대로 표시돼요.

## 6. 승인 규칙

- 승인 요청마다 무작위 `approvalId`와 `nonce`가 있어요. 응답에는 둘 다 필요해요.
- **먼저 도착한 응답 하나만** 적용돼요(터미널·원격 경쟁 포함). 이후 응답은 `already_resolved`.
- 만료(기본 15분, `remoteApprovalTimeoutSeconds` 설정, 최소 30초):
  - 헤드리스 세션: 만료 = **거부**.
  - 터미널 연결 세션: 원격 쪽만 만료되고 터미널 프롬프트는 계속 응답을 받아요.
- 연결 끊김·호스트 종료·긴급 중지·세션 종료 시 대기 승인은 **거부**돼요. 어떤 실패도 자동 허용으로 이어지지 않아요.
- 터미널 연결 세션에서 원격 프롬프트는 터미널의 승인 질문에 절대 답하지 않아요. 파이프 모드에서도 원격 프롬프트는 별도 대기열에 있다가 메인 프롬프트에서만 처리돼요.
- 긴급 중지는 터미널 연결 세션의 대기 요청도 취소해요.

## 7. 복구

- 호스트 프로세스가 살아 있으면 터미널 UI나 원격 기기 연결이 끊겨도 세션은 계속 돌아요.
- `cvp remote-control`은 헤드리스 세션을 `~/.cvp/remote/host-state.json`에 저장해요. 재시작하면 세션(대화 ID·대기열·권한 모드)을 복구하되:
  - 실행 중이던 턴과 명령은 **다시 실행하지 않아요**. `recoveryNote`로 알려요.
  - 대기열은 일시 정지 상태로 보존돼요. 사용자가 확인 후 재개해야 실행돼요.
  - 턴을 시작하기 직전에 "실행 중" 상태를 즉시 저장해요. 저장에 실패하면 턴을 시작하지 않고 대기열을 멈춰요(복구 후 재실행 방지).
  - 정상 종료 중에는 대기열의 다음 요청을 시작하지 않아요.
  - 권한 모드는 현재 호스트 상한을 넘으면 상한으로 낮춰요.
- 런타임 상태(이벤트 버퍼, 대기 승인, 실행 중 작업)는 복구하지 않아요. 새 `epoch`로 시작하므로 클라이언트는 스냅샷을 다시 받아요.

## 8. 위협 모델 요약

| 위협 | 대응 |
|---|---|
| Relay 운영자/침해 | 종단간 암호화, Relay는 공급자 자격 증명을 받지도 저장하지도 않음 |
| 세션 탈취(다른 기기) | 기기 서명 챌린지(Relay) + 서명된 핸드셰이크(호스트) + 등록 기기 확인 |
| 가짜 호스트 | 페어링 때 호스트 지문 고정, `hs2` 서명 검증 |
| 다른 계정 | Relay가 hostId·deviceId를 계정에 묶고 같은 계정 안에서만 전달 |
| 재전송 | 핸드셰이크 nonce 캐시 + 시각 범위, 채널 카운터, 요청 ID 캐시 |
| 페어링 코드 추측/재사용 | 128비트 코드, 1회용, 만료, Relay에 비노출, 페어링 연결 프레임 제한 |
| 권한 상승 | 모드는 낮추기만, 세션 생성 모드는 상한 이하, 슬래시 명령 금지, 원격 "항상 허용" 없음 |
| 폐기된 기기 | 호스트·Relay 양쪽 등록 해제, 현재 연결 즉시 종료 |
| 감사 회피 | 해시 체인 JSONL 감사 로그(`cvp remote audit verify`) |
| Relay가 Web 코드를 제공 | 브라우저 기기는 Relay가 내려준 JS를 실행하므로, 악의적인 Relay 운영자는 브라우저 안에서 복호화된 내용에 접근할 수 있어요. 운영에서는 Web을 신뢰하는 별도 출처에서 제공하는 것을 권장해요(배포 가이드 참고). |

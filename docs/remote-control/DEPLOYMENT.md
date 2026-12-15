# NOAHSOFT Code Remote Control — 배포·운영 가이드

> 이 문서는 구성 방법을 설명해요. 이 변경에서는 운영 배포, `main` 병합, 실제 서버 대상 보안 점검을 하지 않았어요.

## 구성 요소

| 구성 요소 | 실행 위치 | 명령 | 하는 일 |
|---|---|---|---|
| Host Session Controller / Headless Session Manager | 사용자 PC·개발 서버 | `cvp remote-control`, `cvp --remote`, `/remote start` | AgentSession 실행, 승인·대기열·비용·복구 관리 |
| Remote Connector | 호스트 프로세스 안 | (자동) | Relay에 아웃바운드 연결, 기기 핸드셰이크 |
| Remote Relay | 서버 | `cvp relay serve` | 계정 인증, 연결 중계, Web 정적 파일 제공 |
| Remote Web Client | 브라우저(PWA) | Relay 주소로 접속 | 원격 UI |

호스트는 **아웃바운드 연결만** 해요. 호스트 쪽에 포트를 열 필요가 없어요.

## 1. 빌드

```bash
npm ci
```

```bash
npm run build
```

`dist/`(CLI·Relay)와 `dist/web/`(PWA)가 만들어져요. Relay는 기본으로 `dist/web`을 제공해요.

## 2. Relay

### 운영 (NS Account 계정 연결, 권장)

NS Account(`NOAHSOFTKR/oauth2`)는 외부 서비스에 토큰을 발급하지 않고, **Service Account Linking Protocol**(authorize → 동의 → 1회용 code → 서비스 키로 서버 간 교환 → `userId`)만 제공해요(`docs/account-linking-api-contract.md`). 그래서 Relay를 NS Account **서비스**로 등록하고, 사용자 확인은 NS Account가, 토큰 발급·갱신은 Relay가 맡아요.

1. NS Account 관리자가 서비스를 등록해요(최초 1회, oauth2 저장소에서):

   ```bash
   npm run service:create -- cvp-remote "NOAHSOFT Code Remote Control"   # 서비스 키 원문은 이때 한 번만 출력돼요
   npm run service:redirect-uri:add -- cvp-remote "https://relay.example.com/v1/auth/callback"
   ```

2. Relay 환경 변수(서비스 키와 세션 서명 키는 비밀값이에요. 파일 권한 0600 또는 비밀 관리 도구로 넣으세요):

   ```bash
   CVP_NS_ACCOUNT_SERVICE_NAME=cvp-remote
   CVP_NS_ACCOUNT_SERVICE_KEY=nsk_...                    # X-Service-Key. Relay에만 둬요
   CVP_NS_ACCOUNT_BASE_URL=https://account.noahsoft.kr
   CVP_RELAY_PUBLIC_URL=https://relay.example.com        # 등록한 redirect_uri는 정확히 {이 값}/v1/auth/callback
   CVP_RELAY_SESSION_SECRET=<32바이트 이상 임의 값>       # Relay 토큰 서명용. 바꾸면 발급된 access 토큰이 모두 무효
   CVP_NS_ACCOUNT_PKCE=1                                 # NS Account가 confidential PKCE를 지원한 뒤에 켜요(아래 참고)
   cvp relay serve --host 127.0.0.1 --port 8787 --data /var/lib/cvp-relay
   ```

동작:
- **Web(기기)**: 페어링 화면에서 "페어링"을 누르면 NS Account 로그인·동의 화면을 거쳐 돌아와요. Relay는 갱신 토큰을 `cvp_refresh` 쿠키(httpOnly, SameSite=Strict, `Path=/v1/auth`. https에서는 이름이 `__Secure-cvp_refresh`이고 Secure)에 넣고, 페이지는 수명이 짧은 access 토큰만 받아요. 토큰이 만료되면 재연결할 때 자동으로 갱신해요. NS Account 로그인은 그 페이지를 제공한 Relay에서만 동작해요(쿠키가 그 출처에 있어서). Web을 다른 출처에서 제공하면 토큰을 직접 입력해야 해요.
- **호스트**: `cvp remote login`(아래 3장)으로 한 번 로그인하면, 호스트가 갱신 토큰으로 access 토큰을 자동으로 받아요. NS Account에서 돌아오면 "터미널 로그인 확인" 페이지가 계정을 보여 주고, "계속"을 눌러야 터미널로 넘어가요(남이 보낸 로그인 링크로 모르는 사이 로그인되지 않도록).
- 토큰 수명: access 15분, 갱신 토큰 30일(쓸 때마다 회전), 로그인 한 번의 최대 수명 90일. 회전된 갱신 토큰을 다시 쓰면 그 로그인 전체를 로그아웃시켜요(탈취 대응). 단, 회전 직후 30초 동안은 같은 다음 토큰을 다시 돌려줘요(브라우저 탭 여러 개가 동시에 갱신하거나, CLI가 갱신 응답을 받지 못한 경우). 다음 토큰은 서버 키로 계산하므로 Relay가 재시작해도 같아요. 브라우저용 갱신 토큰은 쿠키로만, CLI용은 요청 본문으로만 쓸 수 있어요. 로그인 수는 계정별·클라이언트 종류별로 50개까지이고, 넘으면 가장 오래된 것부터 해제해요.
- 계정 ID는 `ns:<NS Account userId>`예요. 같은 `userId`의 호스트·기기끼리만 연결돼요. `ns:` 접두사는 예약되어 있어서 개발용 인증으로는 만들 수 없어요.
- Relay 데이터 디렉터리의 `auth-sessions.json`에는 갱신 토큰의 SHA-256 해시만 저장해요. 서비스 키는 저장하지도, 클라이언트로 보내지도 않아요.
- `CVP_NS_ACCOUNT_ADAPTER`(아래 어댑터 방식)나 `CVP_RELAY_ENV=development`와 함께 설정하면 시작하지 않아요.
- **PKCE(`CVP_NS_ACCOUNT_PKCE=1`)**: Relay가 NS Account authorize에 `code_challenge`(S256)를, 코드 교환에 `codeVerifier`를 함께 보내요. 콜백 주소의 code가 로그나 Referer로 새어도 verifier 없이는 교환할 수 없어요. verifier는 Relay 키와 `state`로 계산하므로 저장하지 않고 브라우저에도 가지 않아요. NS Account(oauth2)의 confidential PKCE 지원(`NOAHSOFTKR/oauth2` 브랜치 `claude/confidential-pkce`)이 배포되기 전에 켜면 authorize가 `400 PUBLIC_CLIENT_NOT_ALLOWED`로 실패하므로, 기본값은 꺼짐이에요. 배포 후 켜세요. `CVP_RELAY_PUBLIC_URL`이 https일 때만 켤 수 있어요(NS Account는 loopback http 콜백의 PKCE를 데스크톱 클라이언트로 취급해요).
- 로그인 시작 상태는 Relay 메모리에 저장하지 않아요. `state`(HMAC 서명, 191자 이하)와 서명된 1회용 쿠키(`cvp_login_<state 일부>`)로 확인하고, 사용한 `state`만 10분 동안 기억해요.
- NS Account 서버(`/account-links/authorize`)는 로그인할 때마다 동의 화면(Account UI)으로 보내요. 이미 연결한 사용자에게 Account UI가 동의를 자동으로 넘기는지는 API 코드만으로는 확인하지 못했어요. 동의 화면이 매번 뜰 수 있어요.
- **NS Account 교환 한도**: `POST /internal/account-links/exchange`는 호출 IP당 60초에 10회로 제한돼요. 모든 로그인이 Relay 한 곳의 IP에서 교환되므로, Relay 전체에서 분당 로그인 10회가 상한이에요. 넘으면 로그인이 "요청 한도" 오류로 실패해요. 앞단 프록시에서 `/v1/auth/login`·`/v1/auth/callback`에 IP별 요청 제한을 걸어, 한 사용자가 한도를 다 쓰지 못하게 하세요.
- **쿠키 범위**: 쿠키는 Relay 호스트에만 설정하지만, 같은 상위 도메인의 다른 서브도메인은 `Domain=` 쿠키로 덮어쓸 수 있어요(`__Secure-` 접두사로는 막지 못해요). Relay는 신뢰하지 않는 서브도메인이 없는 도메인에 두세요.
- **단일 인스턴스**: CLI 인계 코드(5분, 1회용)와 사용한 `state`는 Relay 프로세스 메모리에 있고, `auth-sessions.json`은 한 프로세스만 써요. Relay를 여러 개로 늘리거나 재시작하는 동안 진행 중인 로그인은 실패할 수 있어요(다시 로그인하면 돼요).

### 운영 (NS Account 어댑터)

토큰을 Relay 밖에서 발급·검증하는 배포라면 어댑터 모듈을 쓸 수 있어요. NS Account의 실제 토큰 검증 규격은 이 저장소에서 확인할 수 없어서, 검증은 **어댑터 모듈**로 분리했어요. 운영자는 아래 함수를 내보내는 모듈을 작성해야 해요.

```js
// /etc/cvp/ns-account-adapter.mjs
export async function verifyAccountToken(token) {
  // NS Account 규격에 맞춰 서명·만료·발급자·대상(audience)을 검증하세요.
  // 성공 시: { accountId: 'acct_123', subject: 'user@example', expiresAt?: 1767225600000 }
  // 실패 시: throw
}
```

- `accountId`는 `[A-Za-z0-9_.:-]{1,128}`이어야 해요. 같은 `accountId`의 호스트·기기끼리만 연결돼요.
- 개발용 토큰(`cvpdev.` 접두사)은 운영 검증기가 항상 거부해요.

```bash
CVP_NS_ACCOUNT_ADAPTER=/etc/cvp/ns-account-adapter.mjs cvp relay serve --host 127.0.0.1 --port 8787 --data /var/lib/cvp-relay
```

- `CVP_RELAY_ENV`를 설정하지 않으면 **운영 모드**예요. 운영 모드에서는 어댑터가 없으면 시작하지 않아요.
- TLS는 앞단 리버스 프록시(nginx, Caddy 등)에서 처리하고, Relay는 루프백에 바인딩하세요. WebSocket 업그레이드(`/v1/connect`)를 전달해야 해요.
- 클라이언트가 Relay에 직접 붙는 배포라면 `CVP_RELAY_MAX_PENDING_PER_ADDRESS=20`처럼 주소별 인증 전 연결 수를 제한할 수 있어요. 리버스 프록시 뒤에서는 모든 클라이언트가 프록시 주소로 보이므로 켜지 말고, 프록시에서 IP별 연결 제한을 거세요.
- 계정 토큰은 연결 시점에 검증해요(이미 열린 연결은 끊지 않아요). 호스트 토큰 갱신은 3장의 토큰 공급 모듈(`CVP_NS_ACCOUNT_TOKEN_PROVIDER`)로 연결해요. 고정 토큰(`CVP_REMOTE_ACCOUNT_TOKEN`)을 쓰면 만료 후 재연결이 거부되고 호스트가 Relay 연결을 멈추므로, 만료 전에 새 토큰으로 재시작해야 해요. 기기 토큰 갱신은 4장을 보세요.
- 다른 도메인에서 Web을 제공한다면 `CVP_RELAY_ALLOWED_ORIGINS=https://remote.example.com`.
- Relay 프로세스 환경에서 공급자 자격 증명 변수(`ANTHROPIC_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, WIF 관련 변수 등)는 시작 시 제거돼요. Relay에 이 값들을 넣지 마세요.
- 데이터 디렉터리: `registry.json`(호스트·기기 공개키와 계정 매핑), `relay-audit.log`(해시 체인 감사 로그). 비밀값은 저장하지 않아요.

nginx 예:

```nginx
location / {
  proxy_pass http://127.0.0.1:8787;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_read_timeout 120s;
}
```

### 개발

```bash
export CVP_RELAY_ENV=development
```

```bash
export CVP_RELAY_DEV_SECRET="$(openssl rand -base64 48)"
```

```bash
cvp relay serve
```

- 개발용 인증은 `CVP_RELAY_ENV=development`이고 `NODE_ENV`가 `production`이 아닐 때만 동작해요. 그 외에는 생성 단계에서 예외가 나요.
- 개발용 Relay는 루프백에만 바인딩돼요(같은 네트워크 테스트는 `CVP_RELAY_DEV_ALLOW_LAN=1`을 명시).
- 개발용 토큰 발급: `cvp relay dev-token <accountId>`.

## 3. 호스트

```bash
export CVP_REMOTE_RELAY_URL=https://relay.example.com
```

또는 `cvp config set remoteRelayUrl https://relay.example.com`. 원격 Relay는 `https`/`wss`만 허용돼요(`http`는 localhost만).

계정 토큰:
- 운영, NS Account 계정 연결 Relay(권장): `cvp remote login [--relay <url>]`을 한 번 실행해요. 안내된 주소를 브라우저에서 열어 로그인하면 끝나요. 호스트가 SSH 너머에 있어서 브라우저가 `127.0.0.1` 콜백을 열지 못하면, 마지막 페이지의 주소창 주소를 터미널에 붙여 넣어요. 로그인 정보는 `~/.cvp/remote/account-session.json`(0600, Relay 갱신 토큰)에 저장되고, 갱신할 때마다 회전돼요. 같은 파일을 쓰는 호스트 프로세스끼리는 잠금 파일로 순서를 지켜요. `cvp remote logout`으로 해제해요. 로그인이 만료되면 호스트는 Relay 연결을 멈추고, 상태에 `cvp remote login`이 필요하다고 표시해요.
- 아래 환경 변수 중 하나라도 있으면 그 값이 `cvp remote login`보다 우선해요.
- 운영, 토큰 공급 모듈: `CVP_NS_ACCOUNT_TOKEN_PROVIDER`에 모듈의 절대 경로(어댑터 방식 Relay용).
- 운영, 고정 토큰: `CVP_REMOTE_ACCOUNT_TOKEN`에 NS Account 토큰. 만료되면 호스트를 재시작해야 해요. 공급 모듈과 고정 토큰은 함께 설정할 수 없어요.
- 개발: `CVP_RELAY_ENV=development`, `CVP_RELAY_DEV_SECRET`(Relay와 같은 값), `CVP_REMOTE_DEV_ACCOUNT=<accountId>`.

모델 공급자 인증은 기존 방식 그대로이고, 호스트 밖으로 나가지 않아요.

### NS Account 토큰 공급 모듈 (호스트 토큰 갱신)

NS Account의 실제 토큰 발급·갱신 규격은 이 저장소에서 확인할 수 없어서, 검증 어댑터처럼 **운영자가 작성하는 모듈**로 분리했어요.

```js
// /etc/cvp/ns-account-token.mjs
export async function getAccountToken() {
  // NS Account 규격에 맞춰 토큰을 발급·갱신하세요(예: refresh token 교환, 서비스 계정 자격 증명 사용).
  // 반환: 'opaque-token' 또는 { token: 'opaque-token', expiresAt: 1767225600000 }  (expiresAt은 ms 단위 epoch)
  // 실패 시: throw
}
```

- 호스트는 토큰을 메모리에만 캐시하고, `expiresAt` 60초 전부터는 Relay에 다시 연결할 때 새 토큰을 받아요. `expiresAt`이 없으면 Relay가 거부할 때까지 같은 토큰을 써요.
- Relay가 토큰을 거부(`unauthorized`)하면 캐시를 버리고 새 토큰으로 다시 연결해요. 연속 3번 거부되면 연결을 멈추고 `/remote status`에 오류를 표시해요.
- 동시에 여러 번 요청돼도 모듈은 한 번만 호출돼요. 호스트는 토큰을 받은 뒤에 Relay 소켓을 열어요. 한 번 호출은 30초 안에 끝나야 하고, 넘기면 시간 초과로 기록하고 재연결 간격을 두고 다시 시도해요.
- 반환 객체에는 `token`, `expiresAt` 외의 필드를 넣을 수 없어요(있으면 거부). `expiresAt`은 60초보다 충분히 뒤여야 해요. 60초 이내면 연결할 때마다 새로 호출해요.
- 빈 값, 공백·제어 문자가 들어간 값, 16KB를 넘는 값, 개발용 토큰(`cvpdev.`), 이미 만료된 토큰은 거부해요. 모듈이 던진 오류 메시지는 로그·상태에 그대로 남기지 않아요(자격 증명 노출 방지).
- 모듈이 쓰는 refresh token 같은 비밀값은 모듈이 직접 관리해요(파일 권한 0600, 비밀 관리 도구 등). CVP는 이 값을 저장하지 않고, Relay에는 발급된 계정 토큰만 보내요.

```bash
cvp --auth api-key remote-control
```

```bash
cvp --auth wif remote-control
```

```bash
cvp --auth wif -c --remote
```

- `remote-control`: 헤드리스 호스트. 세션은 터미널·원격 연결과 무관하게 계속 실행되고 `~/.cvp/remote/host-state.json`에 저장돼요. 기기가 없거나 `--pair`면 페어링 링크를 출력해요. 대화형 터미널에서는 `pair`, `status`, `devices`, `revoke <id>`, `estop`, `quit` 명령을 쓸 수 있어요.
- `--remote` / `/remote start`: 지금 터미널 세션을 원격에 연결해요. `/remote status`, `/remote pair`, `/remote stop`.
- 기기 권한 제한: `cvp remote-control --pair --grant view,approve`.
- 권한 상한은 호스트의 권한 모드(`--permission-mode`, `CVP_PERMISSION_MODE`, config)예요. 원격은 이보다 높일 수 없어요.
- 원격 승인 만료: `cvp config set remoteApprovalTimeoutSeconds 600`(최소 30초, 기본 900초).

오프라인 관리:

```bash
cvp remote devices
```

```bash
cvp remote revoke <deviceId>
```

```bash
cvp remote audit verify
```

실행 중인 호스트는 `devices.json` 변경을 감지해 폐기를 즉시 반영해요.

### 서비스로 실행 (systemd 예)

```ini
[Service]
WorkingDirectory=/srv/project
Environment=CVP_REMOTE_RELAY_URL=https://relay.example.com
EnvironmentFile=/etc/cvp/host.env   # ANTHROPIC_API_KEY 또는 WIF 설정, CVP_NS_ACCOUNT_TOKEN_PROVIDER(또는 CVP_REMOTE_ACCOUNT_TOKEN)
ExecStart=/usr/bin/cvp --auth api-key remote-control
Restart=on-failure
KillSignal=SIGTERM
```

재시작 시 실행 중이던 요청은 다시 실행되지 않고, 대기열은 정지 상태로 보존돼요.

## 4. 기기 연결

1. 호스트가 출력한 링크를 휴대폰·브라우저에서 열어요(QR로 옮겨도 돼요).
2. 화면의 **호스트 지문**이 호스트 터미널의 지문과 같은지 확인해요.
3. 운영(NS Account 계정 연결)에서는 "페어링"을 누르면 NS Account 로그인으로 이동했다가 돌아와요. 돌아온 뒤 지문을 다시 확인하고 "페어링"을 한 번 더 누르세요. 로그인하는 동안 페어링 링크는 그 탭의 sessionStorage에 최대 10분 보관하고, 돌아오면 바로 지워요(10분이 지나면 쓰지 않고 버려요). 어댑터 방식 Relay에서는 NS Account 토큰을 입력해요.
   - 접속할 때 Relay가 저장된 access 토큰을 거부하면, Web은 `POST /v1/auth/refresh`로 새 토큰을 받아 다시 연결해요(`RemoteClient`의 `refreshToken` / `onTokenRefreshed`). 갱신 토큰까지 만료되면 상단의 "NS Account 로그인" 버튼으로 다시 로그인해요. 기기 등록은 그대로 유지돼요.
   - "연결" 패널의 "NS Account 로그아웃"은 이 브라우저의 로그인을 Relay에서 해제해요.
4. 홈 화면에 추가하면 PWA로 실행돼요. 기기 키는 브라우저 IndexedDB에 추출 불가 키로 저장돼요.

## 5. Web 제공 위치

종단간 암호화는 Relay가 메시지를 볼 수 없게 하지만, 브라우저 기기가 **Relay에서 받은 JS를 실행**하면 Relay 운영자가 그 코드를 바꿔 페어링 코드나 복호화된 내용에 접근할 수 있어요. Relay를 직접 운영하지 않는다면 `dist/web`을 신뢰하는 별도 출처(사내 정적 호스팅 등)에서 제공하고, 그 출처를 `CVP_RELAY_ALLOWED_ORIGINS`에 넣으세요. 이때 페어링 링크의 경로를 그 출처로 바꿔 열어야 해요(링크의 `#pair=` 부분은 그대로).

## 6. 운영 점검 목록

- [ ] Relay는 TLS 뒤, 루프백 바인딩
- [ ] `CVP_RELAY_ENV` 미설정(운영) 및 NS Account 계정 연결(서비스 등록·redirect_uri·서비스 키) 또는 어댑터 검증 완료
- [ ] `CVP_NS_ACCOUNT_SERVICE_KEY`, `CVP_RELAY_SESSION_SECRET`은 Relay 환경에만, 권한 제한해 보관
- [ ] 계정 연결 Relay는 단일 인스턴스로 운영하고, 앞단 프록시에서 `/v1/auth/login`·`/v1/auth/callback`에 IP별 요청 제한 적용(NS Account 교환 한도 분당 10회)
- [ ] Relay 환경에 공급자 자격 증명 없음
- [ ] 호스트 `~/.cvp/remote/` 권한 0700/0600 유지(호스트 신원 키 포함)
- [ ] 감사 로그 주기적 `cvp remote audit verify`
- [ ] Web을 Relay와 분리된 신뢰 출처에서 제공(Relay를 제3자가 운영하는 경우)
- [ ] 분실 기기는 `cvp remote revoke` 또는 Web의 기기 관리에서 해제

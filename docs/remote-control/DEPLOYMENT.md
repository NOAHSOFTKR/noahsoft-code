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

### 운영 (NS Account)

NS Account의 실제 토큰 검증 규격은 이 저장소에서 확인할 수 없어서, 검증은 **어댑터 모듈**로 분리했어요. 운영자는 아래 함수를 내보내는 모듈을 작성해야 해요.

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

계정 토큰(운영은 둘 중 하나만 설정해요. 둘 다 있으면 시작하지 않아요):
- 운영, 갱신 지원(권장): `CVP_NS_ACCOUNT_TOKEN_PROVIDER`에 토큰 공급 모듈의 절대 경로.
- 운영, 고정 토큰: `CVP_REMOTE_ACCOUNT_TOKEN`에 NS Account 토큰. 만료되면 호스트를 재시작해야 해요.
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
3. 운영에서는 NS Account 토큰을 입력해요(로그인 연동은 NS Account 규격 확정 후 연결 필요).
   - 기기 쪽 갱신 지점은 `RemoteClient`의 `refreshToken(current)` / `onTokenRefreshed(token)` 옵션이에요. 처음 연결(`connect()`)이나 자동 재연결에서 Relay가 저장된 토큰을 거부하면 연결이 성공할 때까지 한 번만 호출하고, 새 토큰을 돌려주면 그 토큰으로 다시 연결해요. `undefined`를 돌려주거나 새 토큰도 거부되면 `failed` 상태(다시 로그인 필요)가 돼요. Web 앱은 NS Account 로그인 규격이 확정되지 않아 아직 이 옵션을 연결하지 않았고, 토큰이 만료되면 다시 페어링해야 해요.
4. 홈 화면에 추가하면 PWA로 실행돼요. 기기 키는 브라우저 IndexedDB에 추출 불가 키로 저장돼요.

## 5. Web 제공 위치

종단간 암호화는 Relay가 메시지를 볼 수 없게 하지만, 브라우저 기기가 **Relay에서 받은 JS를 실행**하면 Relay 운영자가 그 코드를 바꿔 페어링 코드나 복호화된 내용에 접근할 수 있어요. Relay를 직접 운영하지 않는다면 `dist/web`을 신뢰하는 별도 출처(사내 정적 호스팅 등)에서 제공하고, 그 출처를 `CVP_RELAY_ALLOWED_ORIGINS`에 넣으세요. 이때 페어링 링크의 경로를 그 출처로 바꿔 열어야 해요(링크의 `#pair=` 부분은 그대로).

## 6. 운영 점검 목록

- [ ] Relay는 TLS 뒤, 루프백 바인딩
- [ ] `CVP_RELAY_ENV` 미설정(운영) 및 NS Account 어댑터 검증 완료
- [ ] Relay 환경에 공급자 자격 증명 없음
- [ ] 호스트 `~/.cvp/remote/` 권한 0700/0600 유지(호스트 신원 키 포함)
- [ ] 감사 로그 주기적 `cvp remote audit verify`
- [ ] Web을 Relay와 분리된 신뢰 출처에서 제공(Relay를 제3자가 운영하는 경우)
- [ ] 분실 기기는 `cvp remote revoke` 또는 Web의 기기 관리에서 해제

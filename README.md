# lottery-bot-3

GitHub Actions 기반 동행복권 자동구매/주간결과 요약 워크플로다.

## 빠른 시작

1. [`config/picks.yaml`](/Users/jonghochoi/workspace/lottery-bot-3/config/picks.yaml)에서 고정/랜덤 구매 전략을 정한다.
2. [`config/local.env.example`](/Users/jonghochoi/workspace/lottery-bot-3/config/local.env.example)를 참고해 `config/local.env`를 만든다.
3. 기본 검증부터 돌린다.

```sh
npm ci
npm test
node --experimental-strip-types src/cli.ts buy --mode=dry-run
node --experimental-strip-types src/cli.ts buy --mode=dry-run --product=lotto
node --experimental-strip-types src/cli.ts buy --mode=dry-run --product=pension
node --experimental-strip-types src/cli.ts summarize --mode=dry-run --purchase-source=local-fixture
```

## 로컬 구매 검증

구매 workflow는 GitHub-hosted `ubuntu-24.04` 러너에서 동작한다. 로컬에서는 `scripts/local/buy-ci-fixtures.sh`로 모의 브라우저 테스트와 dry-run을 수행할 수 있다.

Playwright 브라우저가 아직 없으면 먼저 설치한다.

```sh
npx playwright install chromium
```

실사이트 로그인과 구매 페이지 진입만 확인하고, 실제 구매는 하지 않는 smoke 검증:

```sh
scripts/local/buy-smoke.sh
```

실사이트 로그인 + 구매내역 + 결과 조회만으로 `skip` / `would-buy`만 판정하고, 실제 구매는 하지 않는 live-check 검증:

```sh
scripts/local/buy-live-check.sh
```

직접 실행도 가능하다.

```sh
set -a
. ./config/local.env
set +a
node --experimental-strip-types src/cli.ts buy --mode=smoke
node --experimental-strip-types src/cli.ts buy --mode=live-check
```

## 로컬 workflow 검증

`results.yml`은 계속 Ubuntu runner 기준이라 `act`로 검증한다.

```sh
scripts/local/act-results-dry.sh
```

필요하면 live 결과 요약도 `act`로 돌릴 수 있다.

```sh
scripts/local/act-results-live.sh
```

실사이트 구매내역을 직접 읽는 runner-native 실행도 가능하다.

```sh
set -a
. ./config/local.env
set +a
npx playwright install chromium
node --experimental-strip-types src/cli.ts summarize --mode=live
```

## GitHub Actions 운영

- `buy.yml`
  - runner: `ubuntu-24.04`
  - schedule: 매주 월요일 09:00 KST
  - manual mode: `dry-run`, `smoke`, `live-check`, `live`
  - manual product: `all`, `lotto`, `pension`
- `results.yml`
  - runner: `ubuntu-latest`
  - schedule: 매주 일요일 09:00 KST
- `test.yml`
  - runner: `ubuntu-24.04`
  - 코드 변경 시 계정 없이 테스트와 dry-run 실행

운영 전에 권장 순서는 다음이다.

1. `buy.yml`을 `workflow_dispatch mode=dry-run`
2. `buy.yml`을 `workflow_dispatch mode=smoke`
3. `buy.yml`을 `workflow_dispatch mode=live-check`
4. `buy.yml`을 `workflow_dispatch mode=live`

수동 복구가 필요하면 상품만 따로 실행할 수 있다.

1. 로또만: `workflow_dispatch mode=live product=lotto`
2. 연금복권만: `workflow_dispatch mode=live product=pension`

## 랜덤 모드

### 로또

- `fixed`: 같은 번호 세트를 `count`만큼 구매
- `random_same`: 무작위 한 세트를 뽑아 동일하게 `count`만큼 구매
- `random_distinct`: 서로 다른 무작위 세트를 `count`만큼 구매

### 연금복권

- `fixed`: 지정한 조/번호를 구매
- `random`: 실제 구매에서는 무작위 조를 선택한 뒤 사이트의 자동번호 기능으로 1매를 선택한다. dry-run은 번호를 모의 생성한다.

## 주의

- `dry-run`은 로그인하지 않는다.
- `smoke`는 로그인과 구매 페이지 진입만 확인하고 실제 구매는 하지 않는다.
- `live-check`는 로그인과 구매내역/결과 조회만 수행하고 실제 구매는 하지 않는다.
- `buy.yml`의 `diagnose`는 구매 전 내역 확인만 수행하고 구매 및 알림 발송을 하지 않는다.
- `diagnose`에서 `check_screens`를 켜면 두 상품의 화면이 열리는지도 확인한다. 번호 선택과 구매 제출은 하지 않는다.
- `diagnose`의 `check_pension_selection`은 설정에 따른 연금복권 번호 선택과 1매 금액만 검증한다. 결제 버튼을 누르지 않는다.
- `diagnostic_runner`는 진단 모드에서만 적용된다. 기본 Ubuntu와 Intel macOS의 사이트 접속과 화면 진입을 같은 진단으로 비교할 수 있다.
- 구매 전 조회는 사이트의 최대 3개월 제한 안에서 최근 30일의 모든 페이지를 확인한다. 서버 오류나 누락이 있으면 구매를 중단한다.
- 실제 구매의 사전 조회는 결과 확인과 같은 HTTP 구매내역을 읽는다. 구매가 필요할 때만 브라우저를 시작하고 검증된 인증 쿠키를 전달한다.
- `live`만 실제 번호 선택과 구매 확정을 수행한다.
- 실제 구매는 상품별 창에서 회차, 선택 번호, 결제 금액을 검증한다. 연금복권 추천 번호로 바꾸지 않는다.
- 구매 안내 페이지 이동은 번호 선택이나 구매 버튼 클릭 전에만 일시적 연결 오류로 최대 3회 시도한다. 구매 버튼 클릭과 최종 제출은 반복하지 않는다.
- 최종 제출 후 영수증이 확인되지 않으면 재제출 없이 `unconfirmed`로 중단한다. 이 경우 계정 구매내역을 확인하기 전에는 다시 실행하지 않는다.
- 구매 화면 회귀 테스트는 `RUN_PURCHASE_FIXTURES=1 node --experimental-strip-types --test tests/purchase-screen.test.ts`로 실행할 수 있다. 이 테스트는 Chrome에서 모의 화면만 열고 외부 요청을 차단한다.
- GitHub 구매 환경에 맞춰 검증하려면 러너와 같은 Node/npm을 `PATH`에 두고 `sh scripts/local/buy-ci-fixtures.sh`를 실행한다. `PURCHASE_FIXTURE_CHROME`으로 러너와 같은 Chrome 바이너리를 지정할 수 있다. 계정과 알림 환경변수를 제거한 뒤 모의 브라우저 테스트와 dry-run만 수행한다.
- `results.yml`의 live 모드는 브라우저 없이 인증된 HTTP 세션으로 동행복권 구매내역과 티켓 상세를 조회해 주간 요약을 만든다. 내역을 읽지 못하면 오류를 알리고 작업을 실패 처리한다.
- 로그인 페이지 등 내역 조회의 GET 요청은 일시적인 연결 오류에 한해 최대 4회 시도한다(15/30/45/45초 제한, 1/4/10초 대기). 로그인 제출과 결제 제출은 반복하지 않는다.
- 주간 결과는 구매내역의 모든 페이지를 확인한다. 실제 내역이 비어 있는 경우에만 구매 없음으로 표시한다.
- 당첨번호는 동행복권 공개 JSON 응답으로 조회한다. 추첨일까지는 정상 응답에 해당 회차가 없으면 미발표로 표시한다. 추첨일이 지나도 없거나 응답이 잘못된 경우 실패로 처리한다.
- `results.yml`의 `diagnose`는 알림 없이 실제 내역을 조회한다. `target_week`에 `YYYY-Www`를 지정하면 지난 주차를 확인할 수 있다.
- `results.yml` live 에도 `DHLOTTERY_USERNAME`, `DHLOTTERY_PASSWORD` secret 이 필요하다.

# MergeCue

**따로 통과한 PR을 함께 병합했을 때 어떤 조합이 import를 깨뜨리는지 찾습니다.**

[브라우저 데모](https://jinseokim-a.github.io/mergecue/) · [다운로드](https://github.com/jinseokim-a/mergecue/releases/latest) · [English](../README.md)

데모에서 PR을 하나씩 꺼 보세요. 세 개를 모두 켠 뒤 **Try the fix**를 누르면 같은 조합을 한 줄 수정한 결과로 다시 볼 수 있습니다.

![세 PR을 모두 선택했을 때 format의 출처가 두 곳으로 갈리는 화면](demo.png)

예제의 세 PR은 서로 다른 파일을 고칩니다. 41번은 날짜 함수를 다시 내보내고, 42번은 날짜 모듈에 `format`을 추가하고, 43번은 청구서에서 `format`을 가져옵니다. 둘씩은 통과하지만 셋이 합쳐지면 통화와 날짜 모듈이 같은 이름을 내보내 청구서에서 함수를 가져올 수 없습니다.

`index.mjs`에 다음 한 줄을 추가하면 통화 함수가 선택됩니다.

```js
export { format } from './money.mjs';
```

## 바로 실행하기

Linux 또는 macOS에서 Node.js 22.13 이상과 Git 2.43 이상이 필요합니다.

```sh
npx --yes github:jinseokim-a/mergecue#v0.1.0 demo --html demo.html
```

반복 사용하려면 [릴리스](https://github.com/jinseokim-a/mergecue/releases/latest)에서 설치 파일을 내려받아 다음 명령을 실행하세요. 설치 파일 안에 분석에 필요한 패키지가 포함되어 있습니다.

```sh
npm install --global --offline --ignore-scripts ./mergecue-0.1.0.tgz
mergecue demo --fixed
mergecue check --base main feature/dates feature/billing --html report.html
```

GitHub의 열린 PR을 검사하려면 소유자, 저장소명과 PR 번호를 바꿔 입력하세요. 같은 기준 브랜치를 향한 PR만 병합할 순서대로 넣습니다.

```sh
mergecue github OWNER/REPO 12 34 56 --html queue.html
```

이 명령은 선택한 브랜치의 Git 이력을 임시 폴더에 받습니다. 큰 저장소에서는 이미 내려받은 로컬 브랜치를 `check`로 검사하는 편이 좋습니다. 비공개 저장소에는 콘텐츠와 PR 읽기 권한이 있는 `MERGECUE_GITHUB_TOKEN`을 사용합니다.

## 결과 읽기

- **Clear**는 검사한 범위에서 새 오류가 없다는 뜻입니다. 건너뛴 항목도 확인하세요.
- **Broken**은 모듈이나 내보낸 이름이 사라졌거나 같은 이름의 출처가 여러 곳인 경우입니다.
- **Conflict**는 Git 병합 단계에서 충돌이 났다는 뜻입니다. 파일 충돌을 먼저 해결하세요.

후보가 4개 이하면 입력 순서를 유지해 모든 부분집합을 검사합니다. 5~20개라면 최대 120개 조합 안에서 원인을 좁힙니다. 확인된 조합에서 하나라도 빼면 해당 오류가 재현되지 않습니다. 더 작은 다른 조합이 있을 수 있습니다.

대상 프로젝트의 코드를 실행하지 않습니다. 커밋하지 않은 변경은 검사에서 제외됩니다. 외부 패키지, 동적 import, CommonJS와 번들러 별칭 등은 분석이 제한됩니다. 빌드와 테스트는 별도로 실행하세요. 공유 전 보고서에 내부 파일명과 브랜치명이 들어 있는지 확인하세요.

[GitHub Actions 설정과 종료 코드](../README.md) · [기여 방법](../CONTRIBUTING.md) · [MIT 라이선스](../LICENSE)

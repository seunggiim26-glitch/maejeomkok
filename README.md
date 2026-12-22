# 매점콕

학교 매점 주문, 배달 부탁, 선물, 외상, 익명 글을 처리하는 앱입니다. Cloudflare Workers 무료 요금제에서 돌아가고, 기록은 서버에 딸린 저장소(Durable Object)에 남습니다. DB를 따로 만들 필요가 없습니다.

## 올리는 순서

1. dash.cloudflare.com에 가입합니다.
2. Workers & Pages > Create > Import a repository에서 GitHub를 연결하고 이 저장소를 고릅니다.
3. 설정은 그대로 두고 Deploy를 누릅니다. 배포 명령은 `npx wrangler deploy`입니다.
4. 나온 주소(`https://maejeomkok.○○○.workers.dev`)를 바로 열어 가입합니다. **처음 가입한 사람이 매점 관리자가 됩니다.**
5. 설정 탭의 학생 가입 코드를 우리 학교 학생에게만 알려 줍니다.

이후 GitHub의 main에 올린 내용은 자동으로 배포됩니다.

## 돈의 흐름

앱은 돈을 보관하지 않습니다. 학생이 매점이나 친구 계좌로 직접 송금하고, 받은 사람이 은행 앱에서 확인한 뒤 확인 버튼을 누릅니다. 취소한 주문의 환불도 받은 사람이 직접 송금합니다.

## 내 컴퓨터에서 시험하기

`npm install` 후 `npm run dev`

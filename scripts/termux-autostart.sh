# PhotoNest 자동 시작 — Termux의 ~/.bashrc가 읽는다. 서버 세션(photonest)이 없으면 뒤에서 켠다(이미 돌고 있으면 그대로).
#
# 설치(태블릿 Termux에서 한 번):
#   cp ~/photonestai/potonestai/scripts/termux-autostart.sh ~/.photonest-autostart.sh
#   echo '[ -f ~/.photonest-autostart.sh ] && . ~/.photonest-autostart.sh' >> ~/.bashrc
#
# 액자 앱(android-frame, kr.photonest.frame)이 서버가 꺼진 걸 보면 Termux를 잠깐 열어 이 파일이 돌게 한다 —
# 구글 플레이판 Termux에는 다른 앱이 명령을 보내는 RUN_COMMAND 권한이 없어서(2026-12-29 확인).
if [ -z "$TMUX" ] && ! tmux has-session -t =photonest 2>/dev/null; then
    (cd ~/photonestai/potonestai && nohup bash scripts/restart.sh >/dev/null 2>&1 &)
    echo "PhotoNest 서버를 켜는 중이에요 (1~2분)"
fi

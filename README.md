# Fogshot

A two-player hidden-position strategy game. One piece each on an 8x8 board; you cannot see your opponent unless they reveal themselves.

## Rules
- On your turn: **move** to an adjacent tile (diagonals count), **shoot** a beam in one of 8 directions, or **stay still**.
- A beam travels until the board edge, an obstacle or a piece. Hitting your opponent wins.
- Shooting, or staying still 2 turns in a row, reveals your position in the turn log.
- Moving onto your opponent's tile fails: you stay put, lose the turn, and both of you learn you are adjacent.
- Mark tiles (right-click, or the "Mark tiles" button). Marks are private.
- Played entirely with the mouse.

## Files (all in one folder, no subfolders)
- server.js
- index.html
- package.json

## Run it
    npm install
    npm start

Then open http://localhost:3000. For a friend on another network use a tunnel
(cloudflared / ngrok) or GitHub Codespaces (make port 3000 Public), open the
public address yourself, create the game there, and send the invite link.

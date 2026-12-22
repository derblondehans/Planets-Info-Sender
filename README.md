# Planets Info Sender

A Tampermonkey userscript for [planets.nu](https://planets.nu/) that sends
game data to other players through the game's own messages, and takes data
received from them over into your game: planets, starbases, ships,
minefields and map markings.

Desktop interface only.

## Install

1. Install the Tampermonkey browser extension.
2. Open the Tampermonkey dashboard, create a new script and replace its content
   with `planets-info-sender.user.js`, then save.
3. Open a game on planets.nu. A **Send Info** button appears at the bottom left
   of the map.

Both the sender and the receiver need the script to work with the data
automatically. Without it, the receiver still sees a short readable summary.

### Shared button bar

The planets.nu userscripts Minefields, MS calc, Check turn, Turn tasks and
Send Info share one button bar at the bottom left of the map, in this order.
Each script works on its own: whichever starts first creates the bar, the
others add their buttons to it. Only one of their panels is open at a time:
opening one closes the others.

When you leave a game (End Turn or Exit), the buttons and panels are hidden
(from Minefields 0.8.1, MS calc 0.5.1, Check turn 0.6.1, Turn tasks 0.3.1 and
Send Info 0.1.1 on).

## Send

1. Press **Send Info** and open the **Send** tab.
2. Press **Pick on map** and click on the map. The panel lists what is at that
   point: the planet, its starbase (if you can see it), the ships there, the
   minefields that cover the point, and drawings close to it. Press **Add**
   for one item or **Add all**. Picking stays on for more clicks until you
   press **Stop picking** or Esc.
3. To send a whole layer of your map drawings, choose it and press
   **Add whole layer**.
4. Tick the recipients. The panel shows a preview of the message.
5. Press **Send…**, check the list, and press **Send now**.

What is sent:

| Item | Data |
| --- | --- |
| Planet | name, position, owner, turn of the information, friendly code, temperature, colonists, natives (race, government, clans), minerals on the surface and in the ground, densities, megacredits, supplies, mines, factories, defense |
| Starbase | owner, defense, fighters, damage, tech levels |
| Ship | id, name, owner, hull, position, heading, warp, mass, turn |
| Minefield | id, owner, center, radius, mines, web or not, turn |
| Markings | the drawings (points, texts, circles, lines) with their colors and the layer name |

Values the game does not show you are sent as unknown and shown as `?`.
When the game knows only a planet's total minerals, those are sent as the
minerals in the ground, as the client shows them.

A planet sending always includes the planet's friendly code, also for your
own planets. Check the list before you press **Send now**.

## Receive

Messages arrive in the game chat (the messaging sidebar). The script reads
the chat messages the game loads anyway: the newest message of each
conversation, which the game checks every minute, and every conversation you
open. To read all conversations of the game at once, for example for older
messages or a sending split into several parts, press **Load chat messages**
on the **Received** tab. Turn messages of the older kind are read as well.

When a message with data arrives, the button shows how many are still open,
for example **Send Info (2)**, and the panel opens on the **Received** tab.
Each item has:

- **Go to**: centers the map on it.
- **Accept**: takes it over. **Accept all** does this for the whole message.
  **Hide** removes a message from the list without taking it over.

What happens on **Accept**:

- **Planet and starbase data** is written at the start of the planet's note,
  with a heading such as `[Planet info T42 from Feds (alice)]`. Your own text
  stays below it. Data that is already in the note is not added again, also
  when you accept it a second time on another computer. Data for a planet
  whose position does not match your game is refused.
- **Planets you do not know yet** (in games where not every player sees every
  planet) are taken over too: the data goes into the planet's note, which the
  game shows once the planet becomes known, and the planet becomes a map
  marker right away.
- **Markings** are added to a drawing tool layer named
  `Info: <layer> (<sender>)`. A drawing that is already there is not added
  twice.
- **Ships and minefields** become the script's own map markers: a ship as a
  diamond with `#id hull T<turn>` and a dashed line for one turn of its
  course, a minefield as a dashed circle with `MF #id T<turn>`, a planet you
  do not know yet as a small dotted circle with `P<id> name T<turn>` (its
  starbase as a square around it). Newer data for the same object replaces
  the older marker.

### Markers

The **Markers** tab lists the markers. Ship, minefield and planet markers can
be shown or hidden separately, and deleted one by one or all at once. The markers are
kept in a private note of the game, so they follow you to every computer you
play on. They are saved with your turn.

## How the messages are coded

Each message has a readable part and a coded block:

```
[Info Sender] Turn 42: 1 planet, 1 ship
- Planet 5 Vulcan (T41)
- Ship #117 Small Deep Space Freighter (T42)
The userscript planets.nu Info Sender is needed to take this data over automatically.
#PIS1:aB3xYz:1/1:eyJ2IjoxLCJnYW1l...:3f2a91c0#
```

- `PIS1` marks the block as Info Sender data, format version 1.
- `aB3xYz` names the sending; `1/1` is the part. Long sendings are split into
  several messages and put back together on the receiver's side; until all
  parts are there, the sending is shown as incomplete.
- The data is JSON in base64url, followed by a CRC32 checksum. Blocks with a
  wrong checksum are ignored.

Received data is only read, never run. Every value is checked and limited,
and texts are stripped of `<`, `>` and `&` before they reach notes or
drawings.

The sender shown is the player the game's server names for the message (the
account that wrote the chat message), not what the coded data claims. A sending whose coded sender differs from the
message's sender is dropped, and the parts of a long sending are only put
together from messages of the same player. Your own sent messages and data
from other games are left out.

## Client changes

The script uses internal parts of the planets.nu client (`vgap.sendMessage`,
`vgap.processSendMessage`, `vgap.mymessages`, `vgap.getNote`,
`vgap.saveObjectNote`, `vgap.save`, `vgap.map.drawingtool`,
`vgap.map.checkForHit`, `vgap.map.centerMap` and others). If a client update
removes one of them, the panel names what is missing and the script turns
itself off.

## Not yet tested in a game

The script has so far been tested against a fake client only. Still to check
in a real game:

- whether the game's player list carries each player's account id, which the
  script uses to tell who wrote a chat message;
- whether **Load chat messages** marks conversations as read;
- how long a message may be (the script splits after 1,500 coded characters);
- whether the server keeps the coded block unchanged;
- whether the server keeps the script's private marker note (type -517331).

## License

Apache License 2.0, see `LICENSE`.

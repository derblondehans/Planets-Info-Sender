# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

## [0.1.2] - 2026-12-22

### Security

- Received texts can no longer put HTML into a planet note. Before, an entity
  such as `&lt;` passed the check and became a tag in the note, so a crafted
  message could run code in the receiver's game. Texts are now stripped of
  `&` too, and notes are no longer passed through the client's
  `cleanUserInput`.
- The sender of received data is now the player the server names for the
  message. Before, it was what the coded data claimed, so any player could
  send data in another player's name. Sendings with a different coded sender
  are dropped, and parts are only put together from the same player.

### Fixed (receiving)

- Received data is found again. planets.nu now delivers player messages in
  the game chat, which the script did not read, so nothing showed up under
  **Received**. The script now reads the chat messages the game loads, and
  **Load chat messages** reads all conversations of the game.

### Added

- Planets the receiver does not know yet (games where not every player sees
  every planet) can be accepted. Their data goes into the planet's note, shown
  once the planet becomes known, and they become planet markers on the map,
  which can be shown and hidden like the other markers.

### Fixed

- **Accept all** after accepting single items, or accepting again on another
  computer, no longer writes the same block into a planet note twice.
- Unknown values (the client's negative numbers) are shown as `?` instead of
  `-1`. Ground minerals use the planet's totals when the client shows those.
- Planet and starbase data is refused when a planet the receiver knows has a
  different position.
- **Close** works again when the script has turned itself off after a client
  change.
- A send that runs out of time now says that the message may still arrive,
  and a partly sent sending says how many parts went out.

### Changed

- Sendings received with 0.1.1 or earlier show up as open again once, because
  they are now tracked per sender.

## [0.1.1] - 2026-12-10

### Fixed

- Leaving a game (End Turn or Exit) now hides the button and the panel. Before,
  they stayed on the account page with the game list
  ([Planets-Turn-Checker#2](https://github.com/derblondehans/Planets-Turn-Checker/issues/2)). This applies to all scripts of the
  shared button bar.

## [0.1.0] - 2026-12-10

### Added

- Send planets, starbases, ships, minefields and map markings to other players
  as coded in-game messages, picked on the map. Long sendings are split into
  several messages. Each message has a readable summary and a note that the
  script is needed to take the data over.
- Received messages are listed with **Go to** and **Accept**. Planet and
  starbase data is written at the start of the planet's note, markings go to a
  drawing tool layer, ships and minefields become map markers.
- Ship and minefield markers are kept in a private game note and can be shown,
  hidden and deleted.
- **Send Info** button in the button bar shared with the other planets.nu
  userscripts (order 50).

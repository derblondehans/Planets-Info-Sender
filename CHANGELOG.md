# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project uses [Semantic Versioning](https://semver.org/).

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

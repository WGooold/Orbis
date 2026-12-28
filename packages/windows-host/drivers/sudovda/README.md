# SudoVDA

The virtual display driver the host installs (`src/driver.rs`), an Indirect Display Driver by SudoMaker:
https://github.com/SudoMaker/SudoVDA

`SudoVDA.inf`, `SudoVDA.dll` and `sudovda.cat` are version 1.10.9.289 (DriverVer 07/14/2025), as Apollo 0.4.6 ships
them (`drivers/sudovda/` in `Apollo-0.4.6.exe`, https://github.com/ClassicOldSong/Apollo/releases/tag/v0.4.6). They
must stay byte for byte as they are: the catalog lists the hash of the other two.

The catalog comes signed by SudoMaker's own self-signed certificate, which the host never trusts. It installs with the
same catalog signed afresh by a certificate made on the PC for that install, whose private key is never stored: once
the driver is in the driver store, nothing more can be signed with it.

## License

From SudoVDA's README: "MIT and CC0 or Public Domain (for changes I made, please consult Microsoft for their license),
choose the least restrictive option." It is based on Microsoft's Indirect Display Driver sample
(https://github.com/microsoft/Windows-driver-samples), under the Microsoft Public License (MS-PL), which allows
distributing it compiled, as here, with this notice of where it comes from.

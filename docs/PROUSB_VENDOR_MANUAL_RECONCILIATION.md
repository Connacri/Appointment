# ProUSB vendor-manual reconciliation

**Reviewed:** 2026-11-29  
**Purpose:** separate manufacturer-documented lock behavior from Appointment-specific reverse engineering and experimental extensions.

## Source documents

- `proUSB Card Lock Manual In ENGLISH.pdf`
- `System&door lock setup simple Guidance).pdf`
- `proUSB data recover process.pdf`

The vendor manuals describe card behavior and operating procedures. They do not define every raw byte in the 16-byte card record. Byte layouts below are therefore identified separately as database-derived, code-derived, or unverified.

## Authorizing / System card and hotel commissioning

The simple setup guidance specifies one System/Authorizing Card per hotel and says to keep it separately. On a new lock, present the Authorizing Card three times, then present the intended Guest Card once. The guidance says the lock then stores the room number and synchronizes its clock from the card/software time.

The guidance also describes a destructive reset sequence: turn the mechanical key three times, present the Authorizing Card three times, then present a Guest Card once. It states that this clears the lock's stored data. Treat this as a full physical recommissioning operation, not as a routine database reset.

The manuals do not provide enough raw-record evidence to equate the manufacturer's Authorizing/System Card with Appointment's `0x00` Reset or Hard Reset record family. Do not treat those as interchangeable until a genuine card capture and physical-lock test establish the mapping.

A database reset in Appointment cannot remotely revoke cards already encoded and accepted by a physical lock. Each lock must be physically recommissioned with the new hotel's authorizing/configuration process before old cards can be considered invalid. Keep the new hotel's System/Authorizing Card under controlled custody.

## Manufacturer-documented card behavior

| Card | Documented behavior |
|---|---|
| Floor Card | Opens locks on one selected floor within one selected building |
| Building Card | Opens locks within one selected building |
| Master Card | Opens all locks in the hotel/system |
| Emergency Card | Opens all locks and leaves them in an unlocked state |
| Group Card | Opens locks configured for the corresponding group number |
| Loss-Report Card | Reports/revokes a lost card for the relevant locks |
| Check-Out Card | Invalidates the previous guest card for the room |
| Record Card | Collects lock/card records using the supported lock/card hardware |

The manual also documents room definition, room/floor/building setup, group configuration, time setup, and staff-card configuration. A Floor Card is not a hotel-wide pass: its scope includes both a floor and its building.

### Emergency Card — hazardous persistent state

Emergency is not merely a one-time deadbolt override. The manual says the card leaves all locks unlocked. It describes clearing that state by either:

1. Pressing the handle down and presenting the Emergency Card immediately; or
2. Using an ordinary card (for example, Master or Floor) to open the door once.

Appointment therefore requires an explicit confirmation before issuing an Emergency Card. Do not issue it as an ordinary staff credential. The manual does not establish that Emergency ignores encoded validity dates; Appointment must not claim that behavior without a physical test.

## Raw card-layout evidence and confidence

### Floor Card

The current codec uses the genuine Floor Card layout found in the imported CardInfo records referenced by the reverse-engineering notes:

- `[4..5] = 0x7F00`
- `[6] = floor number`
- `[7] = plain BldNo` (not `0x80 | BldNo`)
- `[9] = 0xD0 | card index`

This layout is database-derived. The vendor manual confirms the semantic scope (floor plus building), but does not specify these bytes. Encoder read-back confirms written bytes only; physical lock acceptance still requires testing.

### Building Card

The current codec candidate is:

- `[4] = BldNo`
- `[7] = 0x80 | BldNo`
- `[9] = 0xC0 | card index`

This is **not yet confirmed against a genuine Building Card record or a physical lock**. In particular, the meaning of BldNo zero and the observed second-building scope problem remain open. The UI now warns before issuing a Building Card. Do not mark this path as hardware-verified until the test matrix below passes on a two-building hotel.

### Master and Emergency

The current encoder uses the wildcard building marker for Master/Emergency records. The manufacturer manual supports their broad scope and Emergency's persistent-unlock behavior; it does not specify the raw byte positions.

### Experimental 0x90 Special Card

The vendor manual's documented card list does not define a password-protected 0x90 Special Card. Appointment's 0x90 path is an experimental application extension. Its PIN is reduced to an 8-bit marker and checked by Appointment when the card is read. The lock firmware does not authenticate that PIN, and no physical isolation from Master/Building/Floor/Emergency cards is established.

**Do not describe or use 0x90 as a security credential.** The UI labels it experimental and requires an explicit warning confirmation. A real password-protected lock credential remains unimplemented until the firmware format and lock behavior are reverse-engineered and physically verified.

## Required physical validation matrix

| Test | Expected result | Status |
|---|---|---|
| Floor Card, building 0 / floor X | Only that floor in building 0 opens | Encoder layout covered by unit test; lock test pending |
| Floor Card, building 1 / floor X | Only that floor in building 1 opens | Encoder layout covered by unit test; lock test pending |
| Building Card, building 0 | Only building 0 opens; building 1 remains locked | **Pending — known scope issue** |
| Building Card, building 1 | Only building 1 opens; building 0 remains locked | **Pending** |
| Master Card | All commissioned locks open | Physical test pending |
| Emergency Card | All locks enter persistent unlocked state; documented clear procedure works | Physical test pending |
| New hotel's Authorizing/System Card | Recommissioned locks accept new hotel's cards; old hotel's cards fail | Physical test pending |
| Old hotel's cards before recommissioning | Must not be assumed invalid | Physical reset required |
| 0x90 Special Card | No security guarantee; no production use | Unsupported by vendor documentation |

## Operational safeguards

- A card encoder's read-back is not a lock test. UI success means only that the encoder returned the bytes that were written.
- Preserve the original CardLock MDB before import or recovery. Do not overwrite or reset it automatically.
- Validate every imported building and room against the source MDB; do not infer missing rooms.
- Keep the authorizing/system card separate from ordinary Master, Building, Floor, Guest, and staff cards.
- Do not issue a universal System/Reset card without a second explicit confirmation and a documented recommissioning plan.

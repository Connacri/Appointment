# ProUSB CardLock MDB recovery and safe import

**Reviewed:** 2026-11-29  
**Source:** `proUSB data recover process.pdf` and `System&door lock setup simple Guidance).pdf`

## Manufacturer recovery procedure

The vendor recovery note describes a daily backup named `CardLock` followed by a six-digit date and the `.MDB` extension (example: `CardLock101126.MDB`). The backup directory is configurable in the ProUSB software.

For recovery into the original ProUSB application, the documented sequence is:

1. Close the ProUSB/CardLock application completely.
2. Locate the latest dated `CardLock*.MDB` backup.
3. Copy it to a staging directory. Preserve the dated original unchanged.
4. Rename the staged copy to `CardLock.MDB`.
5. Copy the staged `CardLock.MDB` into the ProUSB installation data directory. The vendor note gives `C:\\Program Files\\proUSB lock system\\` as its example.
6. Confirm overwrite only after preserving the current database.
7. Reopen ProUSB and verify the hotel, buildings, floors, rooms, cards, and lock records.

The manual's overwrite operation is for restoring the vendor application. It is not a safe instruction to overwrite Appointment's application database.

## Appointment import procedure

Appointment should import from a staged MDB and never replace its own live database with the vendor file.

1. Close the vendor application before copying the MDB.
2. Preserve the original MDB and create a separate staged copy.
3. Record the source filename, file size, and SHA-256 checksum.
4. Parse the staged MDB read-only.
5. Validate the expected tables and relationships, including every BuildingInfo row and all associated RoomInfo rows. Do not assume the first building is the only building.
6. Produce a preview with building count, per-building room count, floor count, duplicate room IDs, missing building references, and invalid lock identifiers.
7. Require explicit user confirmation before committing the import.
8. Commit the import transactionally. On any error, roll back without deleting or partially replacing existing hotel data.
9. Keep the source MDB and import report available for audit and recovery.

## Safety constraints

- Never delete the current Appointment database as part of MDB recovery.
- Never modify the only copy of a dated vendor backup.
- Never infer rooms that are absent from the source MDB.
- Never merge two hotel identities just because room numbers match.
- A successful MDB import does not prove that physical locks have been recommissioned for the imported hotel.
- A database restore does not invalidate cards already stored in physical locks. Follow the vendor authorizing/system-card procedure and physically recommission locks when changing hotel identity.

## Remaining validation

- Run import against the hotel's actual MDB and compare all building/room counts with the vendor application.
- Test malformed MDB, duplicate IDs, missing BuildingInfo references, and transaction rollback.
- Verify recovery on a copy of a real vendor database before any production procedure is documented as complete.

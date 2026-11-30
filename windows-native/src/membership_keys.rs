//! Non-exportable, device-scoped P-256 membership signing keys for Windows.
//!
//! Private keys are persisted by the Microsoft Software Key Storage Provider.
//! Only the public SEC1 point and fixed-width signatures leave CNG.

use p256::ecdsa::Signature;
use sha2::{Digest, Sha256};
use std::ffi::c_void;
use std::ptr::null;

type NcryptHandle = usize;
type SecurityStatus = i32;

const NTE_NOT_FOUND: SecurityStatus = 0x8009_0011u32 as i32;
const NTE_BAD_KEYSET: SecurityStatus = 0x8009_0016u32 as i32;
const NTE_EXISTS: SecurityStatus = 0x8009_000Fu32 as i32;
const BCRYPT_ECCPUBLIC_BLOB: &str = "ECCPUBLICBLOB";
const BCRYPT_ECDSA_PUBLIC_P256_MAGIC: u32 = 0x3153_4345;
const P256_PUBLIC_BLOB_LENGTH: usize = 8 + 32 + 32;
const MAX_SCOPE_ID_BYTES: usize = 256;
const MAX_SIGNING_BYTES: usize = 32 * 1024;

#[link(name = "Ncrypt")]
unsafe extern "system" {
    fn NCryptOpenStorageProvider(
        provider: *mut NcryptHandle,
        provider_name: *const u16,
        flags: u32,
    ) -> SecurityStatus;
    fn NCryptCreatePersistedKey(
        provider: NcryptHandle,
        key: *mut NcryptHandle,
        algorithm: *const u16,
        key_name: *const u16,
        legacy_key_spec: u32,
        flags: u32,
    ) -> SecurityStatus;
    fn NCryptOpenKey(
        provider: NcryptHandle,
        key: *mut NcryptHandle,
        key_name: *const u16,
        legacy_key_spec: u32,
        flags: u32,
    ) -> SecurityStatus;
    fn NCryptSetProperty(
        object: NcryptHandle,
        property: *const u16,
        input: *const u8,
        input_length: u32,
        flags: u32,
    ) -> SecurityStatus;
    fn NCryptFinalizeKey(key: NcryptHandle, flags: u32) -> SecurityStatus;
    #[allow(clippy::too_many_arguments)]
    fn NCryptExportKey(
        key: NcryptHandle,
        export_key: NcryptHandle,
        blob_type: *const u16,
        parameters: *const c_void,
        output: *mut u8,
        output_length: u32,
        result_length: *mut u32,
        flags: u32,
    ) -> SecurityStatus;
    #[allow(clippy::too_many_arguments)]
    fn NCryptSignHash(
        key: NcryptHandle,
        padding_info: *const c_void,
        hash: *const u8,
        hash_length: u32,
        signature: *mut u8,
        signature_length: u32,
        result_length: *mut u32,
        flags: u32,
    ) -> SecurityStatus;
    fn NCryptFreeObject(object: NcryptHandle) -> SecurityStatus;
    fn NCryptDeleteKey(key: NcryptHandle, flags: u32) -> SecurityStatus;
}

struct Provider(NcryptHandle);

impl Drop for Provider {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                NCryptFreeObject(self.0);
            }
        }
    }
}

struct Key(NcryptHandle);

impl Drop for Key {
    fn drop(&mut self) {
        if self.0 != 0 {
            unsafe {
                NCryptFreeObject(self.0);
            }
        }
    }
}

fn wide(value: &str) -> Vec<u16> {
    value.encode_utf16().chain(std::iter::once(0)).collect()
}

fn status(operation: &str, code: SecurityStatus) -> String {
    format!(
        "{operation} failed (Windows CNG status 0x{:08X}).",
        code as u32
    )
}

fn open_provider() -> Result<Provider, String> {
    let name = wide("Microsoft Software Key Storage Provider");
    let mut provider = 0;
    let result = unsafe { NCryptOpenStorageProvider(&mut provider, name.as_ptr(), 0) };
    if result != 0 {
        return Err(status(
            "Opening the Windows CNG key storage provider",
            result,
        ));
    }
    if provider == 0 {
        return Err("Windows CNG returned an empty provider handle.".into());
    }
    Ok(Provider(provider))
}

fn scope_key_name(
    workspace_id: &str,
    establishment_id: &str,
    device_id: &str,
) -> Result<String, String> {
    let workspace = workspace_id.as_bytes();
    let establishment = establishment_id.as_bytes();
    let device = device_id.as_bytes();
    if workspace.is_empty()
        || workspace.len() > MAX_SCOPE_ID_BYTES
        || establishment.is_empty()
        || establishment.len() > MAX_SCOPE_ID_BYTES
        || device.is_empty()
        || device.len() > MAX_SCOPE_ID_BYTES
    {
        return Err("Membership scope identifiers must contain 1..256 UTF-8 bytes.".into());
    }

    let mut digest = Sha256::new();
    digest.update((workspace.len() as u16).to_be_bytes());
    digest.update(workspace);
    digest.update((establishment.len() as u16).to_be_bytes());
    digest.update(establishment);
    digest.update((device.len() as u16).to_be_bytes());
    digest.update(device);
    let digest = digest.finalize();
    let mut name = String::from("Appointment.Membership.v1.");
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(name, "{byte:02x}");
    }
    Ok(name)
}

fn open_existing_key(provider: &Provider, key_name: &str) -> Result<Key, String> {
    let key_name_wide = wide(key_name);
    let mut key = 0;
    let opened = unsafe { NCryptOpenKey(provider.0, &mut key, key_name_wide.as_ptr(), 0, 0) };
    if opened != 0 {
        return Err(status(
            "Opening the existing Windows membership signing key",
            opened,
        ));
    }
    if key == 0 {
        return Err("Windows CNG returned an empty membership key handle.".into());
    }
    Ok(Key(key))
}

fn open_or_create_key(provider: &Provider, key_name: &str) -> Result<Key, String> {
    let key_name_wide = wide(key_name);
    let mut key = 0;
    let opened = unsafe { NCryptOpenKey(provider.0, &mut key, key_name_wide.as_ptr(), 0, 0) };
    if opened == 0 {
        if key == 0 {
            return Err("Windows CNG returned an empty membership key handle.".into());
        }
        return Ok(Key(key));
    }
    if opened != NTE_NOT_FOUND && opened != NTE_BAD_KEYSET {
        return Err(status("Opening the Windows membership signing key", opened));
    }

    let algorithm = wide("ECDSA_P256");
    let created = unsafe {
        NCryptCreatePersistedKey(
            provider.0,
            &mut key,
            algorithm.as_ptr(),
            key_name_wide.as_ptr(),
            0,
            0,
        )
    };
    if created == NTE_EXISTS {
        let reopened = unsafe { NCryptOpenKey(provider.0, &mut key, key_name_wide.as_ptr(), 0, 0) };
        if reopened != 0 {
            return Err(status(
                "Reopening a concurrently created membership key",
                reopened,
            ));
        }
        if key == 0 {
            return Err("Windows CNG returned an empty concurrently created key handle.".into());
        }
        return Ok(Key(key));
    }
    if created != 0 {
        return Err(status(
            "Creating the Windows membership signing key",
            created,
        ));
    }
    if key == 0 {
        return Err("Windows CNG returned an empty newly-created key handle.".into());
    }

    // Explicitly prohibit private-key export. CNG retains the key in its provider.
    let property = wide("Export Policy");
    let no_export: u32 = 0;
    let property_status = unsafe {
        NCryptSetProperty(
            key,
            property.as_ptr(),
            (&no_export as *const u32).cast(),
            std::mem::size_of::<u32>() as u32,
            0,
        )
    };
    if property_status != 0 {
        let deleted = unsafe { NCryptDeleteKey(key, 0) };
        if deleted != 0 {
            unsafe {
                NCryptFreeObject(key);
            }
        }
        return Err(status(
            "Disabling membership private-key export",
            property_status,
        ));
    }

    let finalized = unsafe { NCryptFinalizeKey(key, 0) };
    if finalized != 0 {
        let deleted = unsafe { NCryptDeleteKey(key, 0) };
        if deleted != 0 {
            unsafe {
                NCryptFreeObject(key);
            }
        }
        return Err(status(
            "Finalizing the Windows membership signing key",
            finalized,
        ));
    }
    Ok(Key(key))
}

fn public_point(key: &Key) -> Result<[u8; 65], String> {
    let blob_type = wide(BCRYPT_ECCPUBLIC_BLOB);
    let mut blob = [0u8; P256_PUBLIC_BLOB_LENGTH];
    let mut written = 0;
    let result = unsafe {
        NCryptExportKey(
            key.0,
            0,
            blob_type.as_ptr(),
            null(),
            blob.as_mut_ptr(),
            blob.len() as u32,
            &mut written,
            0,
        )
    };
    if result != 0 {
        return Err(status(
            "Exporting the Windows membership public key",
            result,
        ));
    }
    if written as usize != blob.len()
        || u32::from_le_bytes(blob[0..4].try_into().unwrap()) != BCRYPT_ECDSA_PUBLIC_P256_MAGIC
        || u32::from_le_bytes(blob[4..8].try_into().unwrap()) != 32
    {
        return Err("Windows CNG returned a non-canonical P-256 public-key blob.".into());
    }

    let mut point = [0u8; 65];
    point[0] = 0x04;
    point[1..33].copy_from_slice(&blob[8..40]);
    point[33..65].copy_from_slice(&blob[40..72]);
    blob.fill(0);
    Ok(point)
}

/// Provision a device-scoped CNG key and return its public SEC1 point.
/// Calling this repeatedly for the same workspace, establishment and device returns the same key.
pub fn provision_membership_key(
    workspace_id: &str,
    establishment_id: &str,
    device_id: &str,
) -> Result<[u8; 65], String> {
    let key_name = scope_key_name(workspace_id, establishment_id, device_id)?;
    let provider = open_provider()?;
    let key = open_or_create_key(&provider, &key_name)?;
    public_point(&key)
}

/// Read the public point for an already-provisioned device key. Never creates a key.
pub fn get_membership_public_key(
    workspace_id: &str,
    establishment_id: &str,
    device_id: &str,
) -> Result<[u8; 65], String> {
    let key_name = scope_key_name(workspace_id, establishment_id, device_id)?;
    let provider = open_provider()?;
    let key = open_existing_key(&provider, &key_name)?;
    public_point(&key)
}

/// Sign canonical MembershipEvent::signing_bytes using the non-exportable CNG key.
pub fn sign_membership_bytes(
    workspace_id: &str,
    establishment_id: &str,
    device_id: &str,
    signing_bytes: &[u8],
) -> Result<[u8; 64], String> {
    if signing_bytes.is_empty() || signing_bytes.len() > MAX_SIGNING_BYTES {
        return Err("Membership signing payload must contain 1..32768 bytes.".into());
    }

    let key_name = scope_key_name(workspace_id, establishment_id, device_id)?;
    let provider = open_provider()?;
    // Signing must never create a replacement identity after key loss or restore.
    let key = open_existing_key(&provider, &key_name)?;
    let hash = Sha256::digest(signing_bytes);
    let mut raw_signature = [0u8; 64];
    let mut written = 0;
    let result = unsafe {
        NCryptSignHash(
            key.0,
            null(),
            hash.as_ptr(),
            hash.len() as u32,
            raw_signature.as_mut_ptr(),
            raw_signature.len() as u32,
            &mut written,
            0,
        )
    };
    if result != 0 {
        raw_signature.fill(0);
        return Err(status(
            "Signing the membership event with Windows CNG",
            result,
        ));
    }
    if written != raw_signature.len() as u32 {
        raw_signature.fill(0);
        return Err("Windows CNG returned a non-canonical ECDSA signature length.".into());
    }

    let parsed = Signature::from_slice(&raw_signature)
        .map_err(|_| "Windows CNG returned an invalid P-256 signature.".to_string())?;
    let normalized = parsed.normalize_s();
    let bytes = normalized.to_bytes();
    let mut signature = [0u8; 64];
    signature.copy_from_slice(&bytes);
    raw_signature.fill(0);
    Ok(signature)
}

#[cfg(test)]
mod tests {
    use super::*;
    use p256::ecdsa::signature::Verifier;
    use p256::ecdsa::VerifyingKey;

    #[test]
    fn cng_key_is_stable_scoped_and_signatures_verify_as_membership_p256() {
        let scope = format!("membership-provider-test-{}", uuid::Uuid::new_v4());
        let public_key = provision_membership_key("workspace", &scope, "device-A").unwrap();
        let reopened = get_membership_public_key("workspace", &scope, "device-A").unwrap();
        assert_eq!(public_key, reopened);

        let signature = sign_membership_bytes(
            "workspace",
            &scope,
            "device-A",
            b"appointment-membership-vector-v1",
        )
        .unwrap();
        let verifying_key = VerifyingKey::from_sec1_bytes(&public_key).unwrap();
        let parsed = Signature::from_slice(&signature).unwrap();
        assert_eq!(parsed.normalize_s().to_bytes(), parsed.to_bytes());
        verifying_key
            .verify(b"appointment-membership-vector-v1", &parsed)
            .unwrap();

        let other_scope = format!("{scope}-other");
        let other_public_key =
            provision_membership_key("workspace", &other_scope, "device-A").unwrap();
        assert_ne!(public_key, other_public_key);
        let other_device_key = provision_membership_key("workspace", &scope, "device-B").unwrap();
        assert_ne!(public_key, other_device_key);
    }

    #[test]
    fn invalid_scope_and_oversized_signing_payload_fail_closed() {
        assert!(provision_membership_key("", "hotel", "device").is_err());
        assert!(get_membership_public_key("workspace", "unprovisioned-scope", "device").is_err());
        assert!(provision_membership_key("workspace", "hotel", "").is_err());
        assert!(sign_membership_bytes("workspace", "hotel", "device", &[]).is_err());
        assert!(sign_membership_bytes(
            "workspace",
            "unprovisioned-scope",
            "device",
            b"must-not-create-a-key"
        )
        .is_err());
        assert!(sign_membership_bytes(
            "workspace",
            "hotel",
            "device",
            &[0u8; MAX_SIGNING_BYTES + 1]
        )
        .is_err());
    }
}

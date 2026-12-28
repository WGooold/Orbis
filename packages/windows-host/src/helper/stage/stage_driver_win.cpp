#include "stage_win_common.h"
#include "stage_driver_blob_win.h"

#include <wincrypt.h>
#include <ncrypt.h>
#include <setupapi.h>
#include <cfgmgr32.h>
#include <newdev.h>

#include <cstdio>
#include <cstring>
#include <vector>

namespace orbis_stage_win {

namespace {

constexpr wchar_t kSudoVdaHardwareId[] = L"root\\sudomaker\\sudovda";
constexpr wchar_t kOrbisDriverCertSubject[] = L"CN=Orbis Stage Virtual Display Local Authority";
constexpr char kOidCtl[] = "1.3.6.1.4.1.311.10.1";
constexpr char kOidSpcSpOpusInfo[] = "1.3.6.1.4.1.311.2.1.12";

// DER-encoded EKU sequence containing solely id-kp-codeSigning (1.3.6.1.5.5.7.3.3)
constexpr uint8_t kCodeSigningOnlyEkuDer[] = {
    0x30, 0x0a, 0x06, 0x08, 0x2b, 0x06, 0x01, 0x05, 0x05, 0x07, 0x03, 0x03};
// Empty ASN.1 SEQUENCE for Authenticode SpcSpOpusInfo
constexpr uint8_t kEmptySpcOpusDer[] = {0x30, 0x00};

constexpr DWORD kMsgEncoding = X509_ASN_ENCODING | PKCS_7_ASN_ENCODING;

// GUID_DEVCLASS_DISPLAY: {4d36e968-e325-11ce-bfc1-08002be10318}
const GUID kGuidDevClassDisplay = {
    0x4d36e968, 0xe325, 0x11ce, {0xbf, 0xc1, 0x08, 0x00, 0x2b, 0xe1, 0x03, 0x18}};

bool findSudoVdaDevNode(DEVINST& outDevInst) {
    outDevInst = 0;
    HDEVINFO devs = SetupDiGetClassDevsW(&kGuidDevClassDisplay, nullptr, nullptr, DIGCF_PRESENT);
    if (devs == INVALID_HANDLE_VALUE) return false;

    bool found = false;
    for (DWORD idx = 0;; ++idx) {
        SP_DEVINFO_DATA info{};
        info.cbSize = sizeof(info);
        if (!SetupDiEnumDeviceInfo(devs, idx, &info)) break;

        wchar_t buf[512]{};
        DWORD reqBytes = 0;
        if (!SetupDiGetDeviceRegistryPropertyW(
                devs,
                &info,
                SPDRP_HARDWAREID,
                nullptr,
                reinterpret_cast<PBYTE>(buf),
                sizeof(buf) - sizeof(wchar_t),
                &reqBytes)) {
            continue;
        }
        for (const wchar_t* p = buf; *p != L'\0'; p += std::wcslen(p) + 1) {
            if (_wcsicmp(p, kSudoVdaHardwareId) == 0) {
                outDevInst = info.DevInst;
                found = true;
                break;
            }
        }
        if (found) break;
    }
    SetupDiDestroyDeviceInfoList(devs);
    return found;
}

bool extractCatalogCtlContent(const uint8_t* catBytes, size_t catLen, std::vector<uint8_t>& outCtl, std::string& outError) {
    outCtl.clear();
    HCRYPTMSG msg = CryptMsgOpenToDecode(kMsgEncoding, 0, 0, 0, nullptr, nullptr);
    if (!msg) {
        outError = "crypt_msg_open_decode_failed";
        return false;
    }
    struct MsgCloser {
        HCRYPTMSG m;
        ~MsgCloser() { if (m) CryptMsgClose(m); }
    } closer{msg};

    if (!CryptMsgUpdate(msg, catBytes, static_cast<DWORD>(catLen), TRUE)) {
        outError = "crypt_msg_update_decode_failed";
        return false;
    }

    DWORD innerLen = 0;
    if (!CryptMsgGetParam(msg, CMSG_INNER_CONTENT_TYPE_PARAM, 0, nullptr, &innerLen) || innerLen == 0) {
        outError = "catalog_missing_inner_type";
        return false;
    }
    std::vector<char> inner(innerLen + 1, '\0');
    if (!CryptMsgGetParam(msg, CMSG_INNER_CONTENT_TYPE_PARAM, 0, inner.data(), &innerLen)) {
        outError = "catalog_read_inner_type_failed";
        return false;
    }
    if (std::strcmp(inner.data(), kOidCtl) != 0) {
        outError = "catalog_not_ctl";
        return false;
    }

    DWORD contentLen = 0;
    if (!CryptMsgGetParam(msg, CMSG_CONTENT_PARAM, 0, nullptr, &contentLen) || contentLen == 0) {
        outError = "catalog_empty_content";
        return false;
    }
    outCtl.resize(contentLen);
    if (!CryptMsgGetParam(msg, CMSG_CONTENT_PARAM, 0, outCtl.data(), &contentLen)) {
        outError = "catalog_read_content_failed";
        return false;
    }
    outCtl.resize(contentLen);
    return true;
}

struct EphemeralSigningKey {
    NCRYPT_PROV_HANDLE prov = 0;
    NCRYPT_KEY_HANDLE key = 0;
    PCCERT_CONTEXT cert = nullptr;

    ~EphemeralSigningKey() {
        if (cert) {
            CertFreeCertificateContext(cert);
            cert = nullptr;
        }
        if (key) {
            // Delete the persisted key container permanently so nothing else can ever be signed with it.
            if (NCryptDeleteKey(key, 0) != ERROR_SUCCESS) {
                NCryptFreeObject(key);
            }
            key = 0;
        }
        if (prov) {
            NCryptFreeObject(prov);
            prov = 0;
        }
    }
};

bool createEphemeralSelfSignedCert(EphemeralSigningKey& outKey, std::string& outError) {
    if (NCryptOpenStorageProvider(&outKey.prov, MS_KEY_STORAGE_PROVIDER, 0) != ERROR_SUCCESS || !outKey.prov) {
        outError = "ncrypt_open_provider_failed";
        return false;
    }

    GUID g{};
    CoCreateGuid(&g);
    wchar_t keyName[96]{};
    std::swprintf(
        keyName,
        std::size(keyName),
        L"OrbisStageEphemeral_%08lx%04x%04x%02x%02x",
        static_cast<unsigned long>(g.Data1),
        g.Data2,
        g.Data3,
        g.Data4[0],
        g.Data4[1]);

    if (NCryptCreatePersistedKey(outKey.prov, &outKey.key, BCRYPT_RSA_ALGORITHM, keyName, 0, 0) != ERROR_SUCCESS || !outKey.key) {
        outError = "ncrypt_create_key_failed";
        return false;
    }
    DWORD bits = 2048;
    if (NCryptSetProperty(outKey.key, NCRYPT_LENGTH_PROPERTY, reinterpret_cast<PBYTE>(&bits), sizeof(bits), 0) != ERROR_SUCCESS ||
        NCryptFinalizeKey(outKey.key, 0) != ERROR_SUCCESS) {
        outError = "ncrypt_finalize_key_failed";
        return false;
    }

    DWORD nameLen = 0;
    if (!CertStrToNameW(X509_ASN_ENCODING, kOrbisDriverCertSubject, CERT_X500_NAME_STR, nullptr, nullptr, &nameLen, nullptr) ||
        nameLen == 0) {
        outError = "cert_subject_encode_failed";
        return false;
    }
    std::vector<BYTE> subjectDer(nameLen);
    if (!CertStrToNameW(X509_ASN_ENCODING, kOrbisDriverCertSubject, CERT_X500_NAME_STR, nullptr, subjectDer.data(), &nameLen, nullptr)) {
        outError = "cert_subject_encode_failed";
        return false;
    }

    CERT_NAME_BLOB subjectBlob{nameLen, subjectDer.data()};
    CRYPT_ALGORITHM_IDENTIFIER sigAlg{};
    sigAlg.pszObjId = const_cast<LPSTR>(szOID_RSA_SHA256RSA);

    CERT_EXTENSION ekuExt{};
    ekuExt.pszObjId = const_cast<LPSTR>(szOID_ENHANCED_KEY_USAGE);
    ekuExt.fCritical = TRUE;
    ekuExt.Value.cbData = sizeof(kCodeSigningOnlyEkuDer);
    ekuExt.Value.pbData = const_cast<BYTE*>(kCodeSigningOnlyEkuDer);
    CERT_EXTENSIONS exts{1, &ekuExt};

    SYSTEMTIME from{};
    GetSystemTime(&from);
    SYSTEMTIME until = from;
    until.wYear = static_cast<WORD>(from.wYear + 10);
    if (until.wMonth == 2 && until.wDay == 29) until.wDay = 28;

    outKey.cert = CertCreateSelfSignCertificate(
        outKey.key,
        &subjectBlob,
        CERT_CREATE_SELFSIGN_NO_KEY_INFO,
        nullptr,
        &sigAlg,
        &from,
        &until,
        &exts);
    if (!outKey.cert) {
        outError = "cert_create_self_sign_failed";
        return false;
    }
    return true;
}

bool signCatalogWithEphemeralKey(
    const std::vector<uint8_t>& ctlContent,
    const EphemeralSigningKey& sk,
    std::vector<uint8_t>& outSignedCat,
    std::string& outError) {
    CRYPT_ATTR_BLOB opusBlob{sizeof(kEmptySpcOpusDer), const_cast<BYTE*>(kEmptySpcOpusDer)};
    CRYPT_ATTRIBUTE opusAttr{};
    opusAttr.pszObjId = const_cast<LPSTR>(kOidSpcSpOpusInfo);
    opusAttr.cValue = 1;
    opusAttr.rgValue = &opusBlob;

    CMSG_SIGNER_ENCODE_INFO signer{};
    signer.cbSize = sizeof(signer);
    signer.pCertInfo = sk.cert->pCertInfo;
    signer.hNCryptKey = sk.key;
    signer.dwKeySpec = CERT_NCRYPT_KEY_SPEC;
    signer.HashAlgorithm.pszObjId = const_cast<LPSTR>(szOID_NIST_sha256);
    signer.cAuthAttr = 1;
    signer.rgAuthAttr = &opusAttr;

    CERT_BLOB certBlob{sk.cert->cbCertEncoded, sk.cert->pbCertEncoded};
    CMSG_SIGNED_ENCODE_INFO signedInfo{};
    signedInfo.cbSize = sizeof(signedInfo);
    signedInfo.cSigners = 1;
    signedInfo.rgSigners = &signer;
    signedInfo.cCertEncoded = 1;
    signedInfo.rgCertEncoded = &certBlob;

    const DWORD encodedCap = CryptMsgCalculateEncodedLength(
        kMsgEncoding,
        0,
        CMSG_SIGNED,
        &signedInfo,
        const_cast<LPSTR>(kOidCtl),
        static_cast<DWORD>(ctlContent.size()));
    if (encodedCap == 0) {
        outError = "crypt_msg_calc_len_failed";
        return false;
    }

    HCRYPTMSG msg = CryptMsgOpenToEncode(
        kMsgEncoding,
        0,
        CMSG_SIGNED,
        &signedInfo,
        const_cast<LPSTR>(kOidCtl),
        nullptr);
    if (!msg) {
        outError = "crypt_msg_open_encode_failed";
        return false;
    }
    struct MsgCloser {
        HCRYPTMSG m;
        ~MsgCloser() { if (m) CryptMsgClose(m); }
    } closer{msg};

    if (!CryptMsgUpdate(msg, ctlContent.data(), static_cast<DWORD>(ctlContent.size()), TRUE)) {
        outError = "crypt_msg_update_encode_failed";
        return false;
    }

    DWORD outLen = encodedCap + 1024;
    outSignedCat.resize(outLen);
    if (!CryptMsgGetParam(msg, CMSG_CONTENT_PARAM, 0, outSignedCat.data(), &outLen)) {
        outError = "crypt_msg_get_signed_failed";
        return false;
    }
    outSignedCat.resize(outLen);
    return true;
}

bool trustLocalMachineCert(const wchar_t* storeName, const BYTE* certDer, DWORD certLen, std::string& outError) {
    HCERTSTORE store = CertOpenStore(
        CERT_STORE_PROV_SYSTEM_W,
        0,
        0,
        CERT_SYSTEM_STORE_LOCAL_MACHINE,
        storeName);
    if (!store) {
        outError = "cert_open_local_machine_store_failed";
        return false;
    }
    const BOOL ok = CertAddEncodedCertificateToStore(
        store,
        X509_ASN_ENCODING,
        certDer,
        certLen,
        CERT_STORE_ADD_REPLACE_EXISTING,
        nullptr);
    CertCloseStore(store, 0);
    if (!ok) {
        outError = "cert_add_to_store_failed";
        return false;
    }
    return true;
}

void removeLocalMachineOrbisCerts(const wchar_t* storeName) {
    HCERTSTORE store = CertOpenStore(
        CERT_STORE_PROV_SYSTEM_W,
        0,
        0,
        CERT_SYSTEM_STORE_LOCAL_MACHINE | CERT_STORE_OPEN_EXISTING_FLAG,
        storeName);
    if (!store) return;
    const wchar_t* needle = L"Orbis Stage Virtual Display Local Authority";
    while (PCCERT_CONTEXT found = CertFindCertificateInStore(
               store,
               kMsgEncoding,
               0,
               CERT_FIND_SUBJECT_STR_W,
               needle,
               nullptr)) {
        // CertDeleteCertificateFromStore frees `found`.
        if (!CertDeleteCertificateFromStore(found)) {
            break;
        }
    }
    CertCloseStore(store, 0);
}

bool writeBinaryFile(const std::wstring& path, const uint8_t* bytes, size_t len) {
    HANDLE h = CreateFileW(path.c_str(), GENERIC_WRITE, 0, nullptr, CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (h == INVALID_HANDLE_VALUE) return false;
    size_t writtenTotal = 0;
    while (writtenTotal < len) {
        DWORD chunk = static_cast<DWORD>(std::min<size_t>(len - writtenTotal, 1u << 20));
        DWORD wr = 0;
        if (!WriteFile(h, bytes + writtenTotal, chunk, &wr, nullptr) || wr == 0) {
            CloseHandle(h);
            return false;
        }
        writtenTotal += wr;
    }
    CloseHandle(h);
    return true;
}

void cleanupTempFolder(const std::wstring& dir) {
    DeleteFileW((dir + L"\\SudoVDA.inf").c_str());
    DeleteFileW((dir + L"\\SudoVDA.dll").c_str());
    DeleteFileW((dir + L"\\sudovda.cat").c_str());
    RemoveDirectoryW(dir.c_str());
}

bool unpackDriverBundle(const uint8_t* catBytes, size_t catLen, std::wstring& outDir, std::string& outError) {
    wchar_t tmpRoot[MAX_PATH]{};
    if (GetTempPathW(MAX_PATH, tmpRoot) == 0) {
        outError = "get_temp_path_failed";
        return false;
    }
    GUID g{};
    CoCreateGuid(&g);
    wchar_t sub[96]{};
    std::swprintf(
        sub,
        std::size(sub),
        L"orbis-stage-idd-%08lx%04x",
        static_cast<unsigned long>(g.Data1),
        g.Data2);
    outDir = std::wstring(tmpRoot) + sub;
    if (!CreateDirectoryW(outDir.c_str(), nullptr) && GetLastError() != ERROR_ALREADY_EXISTS) {
        outError = "create_temp_dir_failed";
        return false;
    }
    if (!writeBinaryFile(outDir + L"\\SudoVDA.inf", orbis_stage_win_blob::kSudoVdaInf, sizeof(orbis_stage_win_blob::kSudoVdaInf)) ||
        !writeBinaryFile(outDir + L"\\SudoVDA.dll", orbis_stage_win_blob::kSudoVdaDll, sizeof(orbis_stage_win_blob::kSudoVdaDll)) ||
        !writeBinaryFile(outDir + L"\\sudovda.cat", catBytes, catLen)) {
        cleanupTempFolder(outDir);
        outError = "unpack_driver_files_failed";
        return false;
    }
    return true;
}

} // namespace

bool isStageIddAdapterInstalled() {
    DEVINST node = 0;
    return findSudoVdaDevNode(node);
}

bool isStageIddAdapterDisabled() {
    DEVINST node = 0;
    if (!findSudoVdaDevNode(node)) return false;
    ULONG status = 0;
    ULONG problem = 0;
    if (CM_Get_DevNode_Status(&status, &problem, node, 0) != CR_SUCCESS) {
        return false;
    }
    return problem == CM_PROB_DISABLED;
}

bool enableStageIddAdapter(std::string& outError) {
    DEVINST node = 0;
    if (!findSudoVdaDevNode(node)) {
        outError = "idd_adapter_not_installed";
        return false;
    }
    ULONG status = 0;
    ULONG problem = 0;
    if (CM_Get_DevNode_Status(&status, &problem, node, 0) == CR_SUCCESS &&
        (status & DN_STARTED) != 0 && problem == 0) {
        return true;
    }
    const CONFIGRET cr = CM_Enable_DevNode(node, 0);
    if (cr == CR_SUCCESS) {
        return true;
    }
    if (cr == CR_ACCESS_DENIED) {
        outError = "idd_adapter_enable_access_denied";
        return false;
    }
    outError = "idd_adapter_enable_failed_" + std::to_string(static_cast<uint32_t>(cr));
    return false;
}

void disableStageIddAdapterNow() {
    DEVINST node = 0;
    if (!findSudoVdaDevNode(node)) return;
    ULONG status = 0;
    ULONG problem = 0;
    if (CM_Get_DevNode_Status(&status, &problem, node, 0) == CR_SUCCESS && problem == CM_PROB_DISABLED) {
        return;
    }
    CM_Disable_DevNode(node, CM_DISABLE_UI_NOT_OK);
}

bool ensureStageIddDriverReady(std::string& outError) {
    if (isStageIddAdapterInstalled()) {
        return enableStageIddAdapter(outError);
    }

    std::vector<uint8_t> ctl;
    if (!extractCatalogCtlContent(
            orbis_stage_win_blob::kSudoVdaCat,
            sizeof(orbis_stage_win_blob::kSudoVdaCat),
            ctl,
            outError)) {
        return false;
    }

    std::vector<uint8_t> signedCat;
    std::vector<BYTE> publicCertDer;
    {
        EphemeralSigningKey ephemeral;
        if (!createEphemeralSelfSignedCert(ephemeral, outError)) {
            return false;
        }
        if (!signCatalogWithEphemeralKey(ctl, ephemeral, signedCat, outError)) {
            return false;
        }
        publicCertDer.assign(
            ephemeral.cert->pbCertEncoded,
            ephemeral.cert->pbCertEncoded + ephemeral.cert->cbCertEncoded);
        // `ephemeral` destructor runs immediately here, permanently destroying the private key container!
    }

    if (!trustLocalMachineCert(L"Root", publicCertDer.data(), static_cast<DWORD>(publicCertDer.size()), outError) ||
        !trustLocalMachineCert(L"TrustedPublisher", publicCertDer.data(), static_cast<DWORD>(publicCertDer.size()), outError)) {
        return false;
    }

    std::wstring stageDir;
    if (!unpackDriverBundle(signedCat.data(), signedCat.size(), stageDir, outError)) {
        return false;
    }

    HDEVINFO devList = SetupDiCreateDeviceInfoList(&kGuidDevClassDisplay, nullptr);
    if (devList == INVALID_HANDLE_VALUE) {
        cleanupTempFolder(stageDir);
        outError = "setupdi_create_list_failed";
        return false;
    }

    SP_DEVINFO_DATA devData{};
    devData.cbSize = sizeof(devData);
    bool registered = false;
    if (SetupDiCreateDeviceInfoW(
            devList,
            L"Display",
            &kGuidDevClassDisplay,
            nullptr,
            nullptr,
            DICD_GENERATE_ID,
            &devData)) {
        // Multi-SZ hardware ID buffer terminated by double NUL
        wchar_t hwIdMultiSz[64]{};
        std::memcpy(hwIdMultiSz, kSudoVdaHardwareId, sizeof(kSudoVdaHardwareId));
        const DWORD byteLen = static_cast<DWORD>((std::wcslen(kSudoVdaHardwareId) + 2) * sizeof(wchar_t));
        if (SetupDiSetDeviceRegistryPropertyW(
                devList,
                &devData,
                SPDRP_HARDWAREID,
                reinterpret_cast<const BYTE*>(hwIdMultiSz),
                byteLen) &&
            SetupDiCallClassInstaller(DIF_REGISTERDEVICE, devList, &devData)) {
            registered = true;
        }
    }

    if (!registered) {
        SetupDiDestroyDeviceInfoList(devList);
        cleanupTempFolder(stageDir);
        outError = "setupdi_register_device_failed";
        return false;
    }

    const std::wstring infPath = stageDir + L"\\SudoVDA.inf";
    BOOL rebootRequired = FALSE;
    const BOOL updated = UpdateDriverForPlugAndPlayDevicesW(
        nullptr,
        kSudoVdaHardwareId,
        infPath.c_str(),
        INSTALLFLAG_FORCE,
        &rebootRequired);
    const DWORD updateErr = updated ? 0 : GetLastError();

    if (!updated) {
        SetupDiCallClassInstaller(DIF_REMOVE, devList, &devData);
        SetupDiDestroyDeviceInfoList(devList);
        cleanupTempFolder(stageDir);
        outError = "update_driver_for_pnp_failed_" + std::to_string(updateErr);
        return false;
    }

    SetupDiDestroyDeviceInfoList(devList);
    cleanupTempFolder(stageDir);
    return enableStageIddAdapter(outError);
}

int installStageIddDriverCli(bool quiet) {
    std::string err;
    if (!ensureStageIddDriverReady(err)) {
        if (!quiet) std::fprintf(stderr, "Failed to install Orbis Stage virtual display driver: %s\n", err.c_str());
        return 1;
    }
    // Keep adapter sleeping in Device Manager until an active Stage session claims it (Zero-Idle Tax).
    disableStageIddAdapterNow();
    if (!quiet) std::fprintf(stdout, "{\"ok\":true,\"installed\":true}\n");
    return 0;
}

int uninstallStageIddDriverCli(bool quiet) {
    HDEVINFO devs = SetupDiGetClassDevsW(&kGuidDevClassDisplay, nullptr, nullptr, 0);
    int removedNodes = 0;
    if (devs != INVALID_HANDLE_VALUE) {
        for (DWORD idx = 0;; ++idx) {
            SP_DEVINFO_DATA info{};
            info.cbSize = sizeof(info);
            if (!SetupDiEnumDeviceInfo(devs, idx, &info)) break;
            wchar_t buf[512]{};
            if (!SetupDiGetDeviceRegistryPropertyW(
                    devs,
                    &info,
                    SPDRP_HARDWAREID,
                    nullptr,
                    reinterpret_cast<PBYTE>(buf),
                    sizeof(buf) - sizeof(wchar_t),
                    nullptr)) {
                continue;
            }
            for (const wchar_t* p = buf; *p != L'\0'; p += std::wcslen(p) + 1) {
                if (_wcsicmp(p, kSudoVdaHardwareId) == 0) {
                    if (SetupDiCallClassInstaller(DIF_REMOVE, devs, &info)) {
                        ++removedNodes;
                    }
                    break;
                }
            }
        }
        SetupDiDestroyDeviceInfoList(devs);
    }

    std::wstring stageDir;
    std::string err;
    if (unpackDriverBundle(
            orbis_stage_win_blob::kSudoVdaCat,
            sizeof(orbis_stage_win_blob::kSudoVdaCat),
            stageDir,
            err)) {
        if (HMODULE newdev = LoadLibraryW(L"newdev.dll")) {
            using DiUninstallFn = BOOL(WINAPI*)(HWND, LPCWSTR, DWORD, PBOOL);
            if (auto fn = reinterpret_cast<DiUninstallFn>(
                    reinterpret_cast<void*>(GetProcAddress(newdev, "DiUninstallDriverW")))) {
                BOOL reboot = FALSE;
                const std::wstring infPath = stageDir + L"\\SudoVDA.inf";
                fn(nullptr, infPath.c_str(), 0, &reboot);
            }
            FreeLibrary(newdev);
        }
        cleanupTempFolder(stageDir);
    }

    removeLocalMachineOrbisCerts(L"Root");
    removeLocalMachineOrbisCerts(L"TrustedPublisher");
    if (!quiet) std::fprintf(stdout, "{\"ok\":true,\"removedAdapters\":%d}\n", removedNodes);
    return 0;
}

} // namespace orbis_stage_win

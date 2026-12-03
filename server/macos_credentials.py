"""Write generic passwords with Security.framework, keeping secrets out of process arguments."""
from __future__ import annotations

import ctypes as c


def put(service: str, account: str, password: str) -> None:
    security = c.CDLL("/System/Library/Frameworks/Security.framework/Security")
    core = c.CDLL("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
    ptr, size, chars = c.c_void_p, c.c_uint32, c.c_char_p
    service_b, account_b, key_b = (s.encode("utf-8") for s in (service, account, password))
    item = ptr()
    find = security.SecKeychainFindGenericPassword
    find.argtypes = [ptr, size, chars, size, chars, c.POINTER(size), c.POINTER(ptr), c.POINTER(ptr)]
    identity = (None, len(service_b), service_b, len(account_b), account_b)
    status = find(*identity, None, None, c.byref(item))
    if status == -25300:  # errSecItemNotFound
        add = security.SecKeychainAddGenericPassword
        add.argtypes = [ptr, size, chars, size, chars, size, chars, c.POINTER(ptr)]
        status = add(*identity, len(key_b), key_b, None)
    elif status == 0:
        modify = security.SecKeychainItemModifyAttributesAndData
        modify.argtypes = [ptr, ptr, size, chars]
        core.CFRelease.argtypes = [ptr]
        try:
            status = modify(item, None, len(key_b), key_b)
        finally:
            core.CFRelease(item)
    if status:
        raise OSError(status, "钥匙串写入失败")

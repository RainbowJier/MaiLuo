package com.example.admin.common;

/**
 * 文本小工具。
 */
public final class Texts {

    private Texts() {
    }

    /** 去首尾空白；空白串归一为 null（可选字段存 NULL 而不是空字符串，也便于再次清空） */
    public static String trimToNull(String value) {
        if (value == null) {
            return null;
        }
        String trimmed = value.trim();
        return trimmed.isEmpty() ? null : trimmed;
    }
}

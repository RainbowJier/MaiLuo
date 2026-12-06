package com.example.admin.common;

/**
 * 入参校验规则。新增与编辑的 DTO 共用同一份正则，避免两处写法走样。
 */
public final class Rules {

    /** 限定可见 ASCII：BCrypt 只处理前 72 字节，含中文时长度语义会失真 */
    public static final String PASSWORD_PATTERN = "^[\\x21-\\x7E]{6,64}$";
    public static final String PASSWORD_MESSAGE = "密码为 6-64 位字母、数字或符号（不含空格和中文）";

    /** 可选字段：允许留空 */
    public static final String EMAIL_PATTERN = "^(?:[\\w.+-]+@[\\w-]+(\\.[\\w-]+)+)?$";
    public static final String EMAIL_MESSAGE = "邮箱格式不正确";

    /** 可选字段：允许留空 */
    public static final String PHONE_PATTERN = "^(?:1[3-9]\\d{9})?$";
    public static final String PHONE_MESSAGE = "手机号格式不正确";

    private Rules() {
    }
}

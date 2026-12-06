package com.example.admin.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

import javax.crypto.SecretKey;
import javax.crypto.spec.SecretKeySpec;
import java.nio.charset.StandardCharsets;

/**
 * JWT 配置（application.yml 的 app.jwt.*）。
 *
 * @param secret         HS256 签名密钥，取 UTF-8 字节，至少 32 字节
 * @param expireMinutes  令牌有效期（分钟）
 */
@ConfigurationProperties(prefix = "app.jwt")
public record JwtProperties(String secret, @DefaultValue("480") long expireMinutes) {

    private static final int MIN_SECRET_BYTES = 32;

    // 配置不合规时启动即失败，避免带着不安全的密钥运行
    public JwtProperties {
        if (secret == null || secret.getBytes(StandardCharsets.UTF_8).length < MIN_SECRET_BYTES) {
            throw new IllegalStateException("app.jwt.secret 至少需要 " + MIN_SECRET_BYTES + " 字节");
        }
        if (expireMinutes <= 0) {
            throw new IllegalStateException("app.jwt.expire-minutes 必须大于 0");
        }
    }

    public SecretKey hmacKey() {
        return new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256");
    }
}

package com.example.admin.security;

import com.example.admin.config.JwtProperties;
import com.example.admin.module.user.UserVO;
import org.springframework.security.oauth2.jose.jws.MacAlgorithm;
import org.springframework.security.oauth2.jwt.JwsHeader;
import org.springframework.security.oauth2.jwt.JwtClaimsSet;
import org.springframework.security.oauth2.jwt.JwtEncoder;
import org.springframework.security.oauth2.jwt.JwtEncoderParameters;
import org.springframework.security.oauth2.jwt.NimbusJwtEncoder;
import org.springframework.stereotype.Component;

import java.time.Duration;
import java.time.Instant;

/**
 * JWT 签发（HS256）。校验由 SecurityConfig 中的 JwtDecoder 完成，含签名与过期校验。
 */
@Component
public class JwtService {

    private final JwtEncoder encoder;
    private final Duration timeToLive;

    public JwtService(JwtProperties props) {
        this.encoder = NimbusJwtEncoder.withSecretKey(props.hmacKey()).build();
        this.timeToLive = Duration.ofMinutes(props.expireMinutes());
    }

    /** sub 存用户名，uid / role 为自定义声明，供接口层还原当前登录人 */
    public String issue(UserVO user) {
        Instant now = Instant.now();
        JwtClaimsSet claims = JwtClaimsSet.builder()
                .subject(user.username())
                .claim("uid", user.id())
                .claim("role", user.roleCode())
                .issuedAt(now)
                .expiresAt(now.plus(timeToLive))
                .build();
        JwsHeader header = JwsHeader.with(MacAlgorithm.HS256).build();
        return encoder.encode(JwtEncoderParameters.from(header, claims)).getTokenValue();
    }
}

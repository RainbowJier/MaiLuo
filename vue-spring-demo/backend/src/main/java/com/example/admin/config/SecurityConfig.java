package com.example.admin.config;

import jakarta.servlet.http.HttpServletResponse;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.security.config.annotation.web.builders.HttpSecurity;
import org.springframework.security.config.annotation.web.configurers.AbstractHttpConfigurer;
import org.springframework.security.config.http.SessionCreationPolicy;
import org.springframework.security.core.userdetails.UserDetailsService;
import org.springframework.security.core.userdetails.UsernameNotFoundException;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.security.crypto.password.PasswordEncoder;
import org.springframework.security.oauth2.jwt.JwtDecoder;
import org.springframework.security.oauth2.jwt.NimbusJwtDecoder;
import org.springframework.security.web.SecurityFilterChain;
import org.springframework.security.web.AuthenticationEntryPoint;
import org.springframework.security.web.access.AccessDeniedHandler;
import org.springframework.security.web.access.expression.WebExpressionAuthorizationManager;

import java.io.IOException;
import java.nio.charset.StandardCharsets;

/**
 * 无状态的安全配置：除登录接口与 H2 控制台外，全部接口要求 Bearer JWT。
 */
@Configuration(proxyBeanMethods = false)
public class SecurityConfig {

    @Bean
    public PasswordEncoder passwordEncoder() {
        return new BCryptPasswordEncoder();
    }

    @Bean
    public JwtDecoder jwtDecoder(JwtProperties props) {
        return NimbusJwtDecoder.withSecretKey(props.hmacKey()).build();
    }

    /**
     * 覆盖 Boot 自动装配的内存账号（否则每次启动都会打印一个随机密码）。
     * 登录统一走 /api/auth/login 自行校验密码，不使用 Spring Security 的用户体系。
     */
    @Bean
    public UserDetailsService userDetailsService() {
        return username -> {
            throw new UsernameNotFoundException("请通过 /api/auth/login 登录");
        };
    }

    /** H2 控制台是一个免登录的数据库控制台，只放行本机回环地址访问 */
    private static final WebExpressionAuthorizationManager LOOPBACK_ONLY =
            new WebExpressionAuthorizationManager("hasIpAddress('127.0.0.1') or hasIpAddress('::1')");

    @Bean
    public SecurityFilterChain securityFilterChain(HttpSecurity http, JwtDecoder jwtDecoder) throws Exception {
        AuthenticationEntryPoint unauthorized = (request, response, e) ->
                writeJson(response, HttpStatus.UNAUTHORIZED, "未登录或登录已过期");
        AccessDeniedHandler forbidden = (request, response, e) ->
                writeJson(response, HttpStatus.FORBIDDEN, "没有权限执行该操作");

        http
                .csrf(AbstractHttpConfigurer::disable)
                .sessionManagement(s -> s.sessionCreationPolicy(SessionCreationPolicy.STATELESS))
                // H2 控制台使用同源 iframe，仅放宽 frame-options 这一项。
                // 控制台本身不设登录，靠 H2 默认的「仅本机可访问」保护（spring.h2.console.settings.web-allow-others=false）
                .headers(h -> h.frameOptions(f -> f.sameOrigin()))
                .authorizeHttpRequests(auth -> auth
                        .requestMatchers("/api/auth/login").permitAll()
                        .requestMatchers("/h2-console/**").access(LOOPBACK_ONLY)
                        .anyRequest().authenticated())
                .exceptionHandling(e -> e
                        .authenticationEntryPoint(unauthorized)
                        .accessDeniedHandler(forbidden))
                .oauth2ResourceServer(rs -> rs
                        .jwt(c -> c.decoder(jwtDecoder))
                        .authenticationEntryPoint(unauthorized));
        return http.build();
    }

    /** 401 / 403 也返回统一响应体（消息为固定中文常量，直接拼接即可） */
    private static void writeJson(HttpServletResponse response, HttpStatus status, String message) throws IOException {
        response.setStatus(status.value());
        response.setContentType(MediaType.APPLICATION_JSON_VALUE);
        response.setCharacterEncoding(StandardCharsets.UTF_8.name());
        response.getWriter().write("{\"code\":" + status.value() + ",\"message\":\"" + message + "\",\"data\":null}");
    }
}

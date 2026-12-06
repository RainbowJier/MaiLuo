package com.example.admin.config;

import com.baomidou.mybatisplus.core.handlers.MetaObjectHandler;
import com.baomidou.mybatisplus.extension.plugins.MybatisPlusInterceptor;
import com.baomidou.mybatisplus.extension.plugins.inner.PaginationInnerInterceptor;
import org.apache.ibatis.reflection.MetaObject;
import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;

import java.time.LocalDateTime;

@Configuration(proxyBeanMethods = false)
public class MybatisPlusConfig {

    /** 不指定数据库类型：分页方言按 JDBC 连接自动识别，H2 与 MySQL 共用同一份代码 */
    @Bean
    public MybatisPlusInterceptor mybatisPlusInterceptor() {
        MybatisPlusInterceptor interceptor = new MybatisPlusInterceptor();
        interceptor.addInnerInterceptor(new PaginationInnerInterceptor());
        return interceptor;
    }

    /** 创建时间仅在插入时补、更新时间每次写入都刷新 */
    @Bean
    public MetaObjectHandler auditMetaObjectHandler() {
        return new MetaObjectHandler() {
            @Override
            public void insertFill(MetaObject metaObject) {
                LocalDateTime now = LocalDateTime.now();
                fillIfAbsent(metaObject, "createdAt", now);
                fillIfAbsent(metaObject, "updatedAt", now);
            }

            @Override
            public void updateFill(MetaObject metaObject) {
                fill(metaObject, "updatedAt", LocalDateTime.now());
            }
        };
    }

    private static void fillIfAbsent(MetaObject metaObject, String property, Object value) {
        if (metaObject.hasSetter(property) && metaObject.getValue(property) == null) {
            metaObject.setValue(property, value);
        }
    }

    private static void fill(MetaObject metaObject, String property, Object value) {
        if (metaObject.hasSetter(property)) {
            metaObject.setValue(property, value);
        }
    }
}

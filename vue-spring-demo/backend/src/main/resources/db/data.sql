-- 种子数据（H2 / MySQL 通用，幂等：已存在则跳过）。
-- 所有初始账号的密码都是 admin123（同一枚 BCrypt 哈希）。
-- 不写死 id：角色通过编码子查询关联，避免显式 id 与自增序列错位。
-- 用户插入顺序即 id 顺序，看板「最近新增用户」据此倒序展示。

-- ---------- 角色 ----------
INSERT INTO sys_role (role_code, role_name, status, remark, created_at, updated_at)
SELECT 'admin', '超级管理员', 1, '内置角色，不可删除、不可停用', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_role WHERE role_code = 'admin');

INSERT INTO sys_role (role_code, role_name, status, remark, created_at, updated_at)
SELECT 'operator', '运营人员', 1, '负责日常业务数据的维护', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_role WHERE role_code = 'operator');

INSERT INTO sys_role (role_code, role_name, status, remark, created_at, updated_at)
SELECT 'viewer', '只读访客', 1, '只能查看，不参与维护', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_role WHERE role_code = 'viewer');

-- ---------- 用户 ----------
INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'admin', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '超级管理员', 'admin@example.com', '13800000001',
       (SELECT id FROM sys_role WHERE role_code = 'admin'), 1, '内置管理员，不可删除、不可停用', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'admin');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'zhangsan', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '张三', 'zhangsan@example.com', '13800000002',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'zhangsan');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'lisi', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '李四', 'lisi@example.com', '13800000003',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'lisi');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'wangwu', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '王五', 'wangwu@example.com', '13800000004',
       (SELECT id FROM sys_role WHERE role_code = 'viewer'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'wangwu');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'zhaoliu', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '赵六', 'zhaoliu@example.com', '13800000005',
       (SELECT id FROM sys_role WHERE role_code = 'viewer'), 0, '长期未登录，已停用', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'zhaoliu');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'sunqi', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '孙七', 'sunqi@example.com', '13800000006',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'sunqi');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'zhouba', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '周八', 'zhouba@example.com', '13800000007',
       (SELECT id FROM sys_role WHERE role_code = 'viewer'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'zhouba');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'wujiu', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '吴九', 'wujiu@example.com', '13800000008',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 0, '已离职', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'wujiu');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'zhengshi', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '郑十', 'zhengshi@example.com', '13800000009',
       (SELECT id FROM sys_role WHERE role_code = 'viewer'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'zhengshi');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'qianyi', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '钱一', 'qianyi@example.com', '13800000010',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'qianyi');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'liuer', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '刘二', 'liuer@example.com', '13800000011',
       (SELECT id FROM sys_role WHERE role_code = 'viewer'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'liuer');

INSERT INTO sys_user (username, password, nickname, email, phone, role_id, status, remark, created_at, updated_at)
SELECT 'chensan', '$2a$10$Co1Tp/Nr4RJJIFlQeW1GvuD0nBxclVobzC7kSPR3eHGPzRLUI/Jzq', '陈三', 'chensan@example.com', '13800000012',
       (SELECT id FROM sys_role WHERE role_code = 'operator'), 1, NULL, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP
WHERE NOT EXISTS (SELECT 1 FROM sys_user WHERE username = 'chensan');

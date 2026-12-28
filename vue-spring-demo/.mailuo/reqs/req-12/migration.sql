-- ============================================================
-- MaiLuo 增量迁移脚本 · 部门管理 · MySQL 8.0
-- 表之间不建物理外键（项目规范）：引用关系由应用层保证
-- ============================================================

-- ------------------------------------------------------------
-- 变更表：sys_department（部门表）
-- ------------------------------------------------------------
ALTER TABLE `sys_department` MODIFY COLUMN `dept_name` VARCHAR(50) NOT NULL COMMENT '部门名称；同一上级部门下不允许同名（uk_dept_parent_name 唯一索引兜底，顶级部门 parent_id 为 NULL 时唯一索引不生效，仍需应用层校验）';
CREATE UNIQUE INDEX `uk_dept_parent_name` ON `sys_department` (`parent_id`, `dept_name`);

-- ------------------------------------------------------------
-- 变更表：sys_user（用户表）
-- ------------------------------------------------------------
ALTER TABLE `sys_user` MODIFY COLUMN `dept_id` BIGINT NULL COMMENT '部门 ID，引用 sys_department.id（不建物理外键，应用层保证部门存在且启用后方可新归属）；长期保持可空：种子用户与历史数据保持 NULL，新建用户由应用层要求必选（引用 t_sys_department.id）';

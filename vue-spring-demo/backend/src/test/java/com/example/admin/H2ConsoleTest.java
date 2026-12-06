package com.example.admin;

import org.junit.jupiter.api.Test;
import org.springframework.boot.test.context.SpringBootTest;
import org.springframework.boot.test.web.server.LocalServerPort;

import java.net.URI;
import java.net.URLEncoder;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.nio.charset.StandardCharsets;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import static org.assertj.core.api.Assertions.assertThat;

/**
 * H2 控制台挂在它自己的 Servlet 上，MockMvc 只经过过滤链和 DispatcherServlet，测不到它，
 * 所以这里起真实端口走一遍完整流程。
 * 控制台不使用 Cookie，而是用 URL 里的 jsessionid 参数识别会话。
 */
@SpringBootTest(webEnvironment = SpringBootTest.WebEnvironment.RANDOM_PORT, properties =
        // 独立库名：不与 MockMvc 测试共用同一个内存库
        "spring.datasource.url=jdbc:h2:mem:admin_demo_console;MODE=MySQL;DATABASE_TO_LOWER=TRUE;"
                + "CASE_INSENSITIVE_IDENTIFIERS=TRUE;DB_CLOSE_DELAY=-1")
class H2ConsoleTest {

    private static final Pattern SESSION_ID = Pattern.compile("jsessionid=([0-9a-f]+)");
    private static final String JDBC_URL = "jdbc:h2:mem:admin_demo_console;MODE=MySQL;DATABASE_TO_LOWER=TRUE;"
            + "CASE_INSENSITIVE_IDENTIFIERS=TRUE;DB_CLOSE_DELAY=-1";

    @LocalServerPort
    int port;

    private final HttpClient client = HttpClient.newHttpClient();

    @Test
    void consoleRequiresLoginThenListsTablesAndRunsQueries() throws Exception {
        String base = "http://localhost:" + port + "/h2-console";

        // 首页：未登录时引导到登录页，并分配一个会话 id
        HttpResponse<String> index = send(GET(base + "/"));
        assertThat(index.statusCode()).isEqualTo(200);
        String sessionId = sessionIdIn(index.body());
        assertThat(sessionId).as("首页应分配 jsessionid").isNotNull();
        assertThat(index.body()).contains("login.jsp?jsessionid=" + sessionId);

        // 未登录直接访问框架页：401
        assertThat(send(GET(base + "/frameset.jsp?jsessionid=" + sessionId)).statusCode()).isEqualTo(401);

        // 按登录表单提交，成功后直接返回框架页
        sessionId = logIn(base, sessionId, "");
        HttpResponse<String> tables = send(GET(base + "/tables.do?jsessionid=" + sessionId));
        assertThat(tables.statusCode()).isEqualTo(200);
        assertThat(tables.body()).contains("'table', 'sys_user'").contains("'table', 'sys_role'");

        HttpResponse<String> query = send(POST(base + "/query.do?jsessionid=" + sessionId,
                form("jsessionid", sessionId, "sql", "SELECT COUNT(*) AS CNT FROM sys_user")));
        assertThat(query.statusCode()).isEqualTo(200);
        assertThat(query.body()).contains("<th>cnt</th></tr><tr><td>12</td></tr>");
    }

    @Test
    void consoleRejectsWrongPassword() throws Exception {
        String base = "http://localhost:" + port + "/h2-console";
        String sessionId = sessionIdIn(send(GET(base + "/")).body());

        // 密码错误：login.do 返回的还是登录页，而不是框架页
        HttpResponse<String> login = send(POST(base + "/login.do?jsessionid=" + sessionId,
                form("jsessionid", sessionId, "url", JDBC_URL, "user", "sa", "password", "wrong")));
        assertThat(login.statusCode()).isEqualTo(200);
        assertThat(login.body()).doesNotContain("tables.do");

        // 未登录的会话查不了表
        assertThat(send(GET(base + "/tables.do?jsessionid=" + sessionId)).body()).doesNotContain("'table', 'sys_user'");
    }

    /** 提交登录表单，断言成功，并返回登录后应使用的会话 id */
    private String logIn(String base, String sessionId, String password) throws Exception {
        HttpResponse<String> login = send(POST(base + "/login.do?jsessionid=" + sessionId,
                form("jsessionid", sessionId, "url", JDBC_URL, "user", "sa", "password", password)));
        assertThat(login.statusCode()).isEqualTo(200);
        assertThat(login.body()).as("登录成功应返回框架页").contains("tables.do");
        // 登录后以框架页里的 jsessionid 为准
        String loggedInId = sessionIdIn(login.body());
        assertThat(loggedInId).isNotNull();
        return loggedInId;
    }

    private HttpResponse<String> send(HttpRequest request) throws Exception {
        return client.send(request, HttpResponse.BodyHandlers.ofString());
    }

    private static HttpRequest GET(String url) {
        return HttpRequest.newBuilder(URI.create(url)).GET().build();
    }

    private static HttpRequest POST(String url, String formBody) {
        return HttpRequest.newBuilder(URI.create(url))
                .header("Content-Type", "application/x-www-form-urlencoded")
                .POST(HttpRequest.BodyPublishers.ofString(formBody, StandardCharsets.UTF_8))
                .build();
    }

    private static String form(String... keyValues) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < keyValues.length; i += 2) {
            if (i > 0) {
                sb.append('&');
            }
            sb.append(URLEncoder.encode(keyValues[i], StandardCharsets.UTF_8))
                    .append('=')
                    .append(URLEncoder.encode(keyValues[i + 1], StandardCharsets.UTF_8));
        }
        return sb.toString();
    }

    private static String sessionIdIn(String html) {
        Matcher matcher = SESSION_ID.matcher(html);
        return matcher.find() ? matcher.group(1) : null;
    }
}

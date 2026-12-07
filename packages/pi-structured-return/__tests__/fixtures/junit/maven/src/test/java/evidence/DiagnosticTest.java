package evidence;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.assertEquals;
class DiagnosticTest {
    static int attempts = 0;
    @Test void flaky() { assertEquals(1, attempts++, "retry evidence"); }
    @Test void failure() { assertEquals("expected", "actual", "failure evidence"); }
    @Test void error() { origin(); }
    static void origin() { throw new IllegalStateException("origin evidence"); }
}

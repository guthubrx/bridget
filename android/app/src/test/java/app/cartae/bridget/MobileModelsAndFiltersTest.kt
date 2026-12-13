package app.cartae.bridget

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MobileModelsAndFiltersTest {
    @Test
    fun notificationFilterRespectsProjectAndUrgency() {
        val prefs = NotificationFilterPreferences(
            projects = setOf("bridget"),
            minUrgency = NotificationUrgency.HIGH,
        )
        assertTrue(NotificationFilterController.shouldNotify(prefs, "bridget", "high"))
        assertFalse(NotificationFilterController.shouldNotify(prefs, "bridget", "normal"))
        assertFalse(NotificationFilterController.shouldNotify(prefs, "autre", "high"))

        val roundtrip = NotificationFilterPreferences.fromMap(prefs.toMap())
        assertEquals(prefs, roundtrip)
    }

    @Test
    fun ledgerSearchFiltersByTermAndProject() {
        val items = listOf(
            mapOf("id" to "1", "agent_id" to "a1", "project" to "bridget", "from" to "codex", "body" to "Audit sécurité terminé", "ts" to 100L),
            mapOf("id" to "2", "agent_id" to "a2", "project" to "parix", "from" to "claude", "body" to "Autre sujet", "ts" to 200L),
        )
        val parsed = LedgerSearchController.parseSearchEntries(items)
        assertEquals(2, parsed.size)
        val matches = LedgerSearchController.filterLocal(parsed, "sécurité", "bridget")
        assertEquals(1, matches.size)
        assertEquals("1", matches.first().id)
    }

    @Test
    fun agentSummaryMarksStoppedAgentRelaunchable() {
        val items = listOf(
            mapOf("agent_id" to "u1", "display_name" to "Worker", "state" to "stopped", "host" to "mac", "project" to "bridget"),
            mapOf("agent_id" to "u2", "display_name" to "Live", "state" to "connected", "host" to "mac", "project" to "bridget"),
        )
        val agents = OptInAgentActionController.parseAgentSummaries(items)
        assertTrue(agents[0].canRelaunch)
        assertFalse(agents[1].canRelaunch)
    }
}

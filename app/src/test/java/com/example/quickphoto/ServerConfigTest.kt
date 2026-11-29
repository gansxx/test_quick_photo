package com.example.quickphoto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ServerConfigTest {
  @Test
  fun parseValidServerConfig() {
    val config = parseServerConfig(" 192.168.31.8 ", "3000")
    assertEquals(ServerConfig("192.168.31.8", 3000), config)
    assertNull(parseServerConfig("", "3000"))
    assertNull(parseServerConfig("192.168.31.8", "99999"))
  }

  @Test
  fun parseDiscoveryPayload() {
    val discovered = parseDiscoveryResponse("""{"service":"quick-photo","port":3000}""", "192.168.31.8")
    assertEquals(DiscoveredServer("192.168.31.8", 3000), discovered)
  }

  @Test
  fun networkTimeoutClampingAndParsing() {
    assertEquals(MIN_NETWORK_TIMEOUT_SECONDS, clampNetworkTimeoutSeconds(0))
    assertEquals(MAX_NETWORK_TIMEOUT_SECONDS, clampNetworkTimeoutSeconds(500))
    assertEquals(30, clampNetworkTimeoutSeconds(30))
    assertEquals(45, parseNetworkTimeoutSeconds(" 45 "))
    assertEquals(DEFAULT_NETWORK_TIMEOUT_SECONDS, parseNetworkTimeoutSeconds("invalid"))
    assertEquals(MIN_NETWORK_TIMEOUT_SECONDS, parseNetworkTimeoutSeconds("1"))
  }
}

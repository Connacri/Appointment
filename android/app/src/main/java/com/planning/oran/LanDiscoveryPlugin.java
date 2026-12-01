package com.planning.oran;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageManager;
import android.net.wifi.WifiManager;
import android.os.Build;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;

import org.json.JSONObject;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.net.DatagramPacket;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.MulticastSocket;
import java.net.NetworkInterface;
import java.net.SocketException;
import java.nio.charset.StandardCharsets;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.Iterator;
import java.util.Map;
import java.util.UUID;

@CapacitorPlugin(
    name = "LanDiscovery",
    permissions = {
        @Permission(
            alias = "nearbyDevices",
            strings = { Manifest.permission.NEARBY_WIFI_DEVICES }
        ),
        @Permission(
            alias = "localNetwork",
            strings = { "android.permission.ACCESS_LOCAL_NETWORK" }
        )
    }
)
public final class LanDiscoveryPlugin extends Plugin {
    private static final String MULTICAST_GROUP = "239.255.42.99";
    private static final int DISCOVERY_PORT = 45871;
    private static final int PROTOCOL_VERSION = 1;
    private static final int MAX_PACKET_BYTES = 1024;
    private static final int MAX_DISCOVERED_PEERS = 128;
    private static final long ANNOUNCE_INTERVAL_MS = 3000L;
    private static final long PEER_TIMEOUT_MS = 12000L;
    private static final int RECEIVE_TIMEOUT_MS = 250;

    private static final class PeerSeen {
        final String address;
        final String peerName;
        final int pakePort;
        final int noisePort;
        final long lastSeenAt;

        PeerSeen(String address, String peerName, int pakePort, int noisePort, long lastSeenAt) {
            this.address = address;
            this.peerName = peerName;
            this.pakePort = pakePort;
            this.noisePort = noisePort;
            this.lastSeenAt = lastSeenAt;
        }
    }

    private final Object workerLock = new Object();
    private volatile long workerGeneration;
    private volatile MulticastSocket socket;
    private volatile Thread worker;
    private volatile boolean discoveryRequested;
    private volatile boolean permissionGranted;
    private volatile String nodeId;
    private volatile int advertisedPakePort;
    private volatile int advertisedNoisePort;
    private WifiManager.MulticastLock multicastLock;

    @PluginMethod
    public void resetNodeIdentity(PluginCall call) {
        try {
            String rotated = persistNodeId(UUID.randomUUID().toString());
            nodeId = rotated;
            JSObject result = new JSObject();
            result.put("nodeId", rotated);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Impossible de renouveler l'identité P2P locale : " + error.getMessage());
        }
    }

    @PluginMethod
    public void getNodeIdentity(PluginCall call) {
        try {
            JSObject result = new JSObject();
            result.put("nodeId", getOrCreateNodeId());
            call.resolve(result);
        } catch (Exception error) {
            call.reject("Impossible de lire l'identité P2P locale : " + error.getMessage());
        }
    }

    @PluginMethod
    public void startDiscovery(PluginCall call) {
        discoveryRequested = true;
        try {
            String requestedNodeId = call.getString("nodeId");
            int pakePort = call.getInt("pakePort", 0);
            int noisePort = call.getInt("noisePort", 0);
            if (pakePort < 0 || pakePort > 65535 || noisePort < 0 || noisePort > 65535
                || ((pakePort == 0) != (noisePort == 0))
                || (pakePort != 0 && pakePort == noisePort)) {
                throw new IllegalArgumentException(
                    "Les ports PAKE et Noise doivent être absents ensemble ou former une paire distincte."
                );
            }
            advertisedPakePort = pakePort;
            advertisedNoisePort = noisePort;
            nodeId = requestedNodeId == null || requestedNodeId.trim().isEmpty()
                ? getOrCreateNodeId()
                : persistNodeId(requestedNodeId);
            String missingAlias = requiredPermissionAlias();
            if (missingAlias != null && !hasLanPermission(missingAlias)) {
                if (!isPermissionDeclared(missingAlias)) {
                    throw new IllegalStateException(
                        "Le manifeste Android doit déclarer l'autorisation LAN requise pour le target SDK actuel."
                    );
                }
                permissionGranted = false;
                requestPermissionForAlias(missingAlias, call, "lanPermissionCallback");
                return;
            }
            permissionGranted = true;
            startForCall(call);
        } catch (Exception error) {
            discoveryRequested = false;
            permissionGranted = false;
            call.reject("Impossible d'initialiser l'identité P2P : " + error.getMessage());
        }
    }

    @PermissionCallback
    private void lanPermissionCallback(PluginCall call) {
        if (!discoveryRequested) {
            call.reject("La découverte LAN a été annulée.");
            return;
        }
        String alias = requiredPermissionAlias();
        if (alias != null && !hasLanPermission(alias)) {
            discoveryRequested = false;
            permissionGranted = false;
            call.reject("L'autorisation Android d'accès au réseau local est nécessaire à la découverte des appareils Appointment.");
            return;
        }
        permissionGranted = true;
        startForCall(call);
    }

    private void startForCall(PluginCall call) {
        try {
            startWorker();
            JSObject result = new JSObject();
            result.put("nodeId", nodeId);
            result.put("protocolVersion", PROTOCOL_VERSION);
            result.put("discoveryOnly", true);
            if (advertisedPakePort != 0) {
                result.put("pakePort", advertisedPakePort);
                result.put("noisePort", advertisedNoisePort);
            }
            call.resolve(result);
        } catch (Exception error) {
            if (Build.VERSION.SDK_INT == 36
                && !hasLanPermission("nearbyDevices")
                && isLocalNetworkPermissionError(error)) {
                permissionGranted = false;
                requestPermissionForAlias("nearbyDevices", call, "nearbyDevicesCompatCallback");
                return;
            }
            discoveryRequested = false;
            permissionGranted = false;
            call.reject("La découverte LAN Appointment n'a pas pu démarrer : " + error.getMessage());
        }
    }

    @PermissionCallback
    private void nearbyDevicesCompatCallback(PluginCall call) {
        if (!discoveryRequested) {
            call.reject("La découverte LAN a été annulée.");
            return;
        }
        if (!hasLanPermission("nearbyDevices")) {
            discoveryRequested = false;
            permissionGranted = false;
            call.reject("Autorisez Appareils à proximité pour rétablir l'accès LAN sur Android 16 en mode de compatibilité.");
            return;
        }
        permissionGranted = true;
        startForCall(call);
    }

    private boolean isLocalNetworkPermissionError(Exception error) {
        Throwable current = error;
        while (current != null) {
            String message = current.getMessage();
            if (current instanceof SecurityException
                || (message != null
                    && (message.toLowerCase().contains("eperm")
                        || message.toLowerCase().contains("operation not permitted")
                        || message.toLowerCase().contains("permission denied")))) {
                return true;
            }
            current = current.getCause();
        }
        return false;
    }

    @PluginMethod
    public void requestAndroid16CompatibilityPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT != 36) {
            call.reject("Cette autorisation de compatibilité ne concerne qu'Android 16.");
            return;
        }
        discoveryRequested = true;
        if (hasLanPermission("nearbyDevices")) {
            permissionGranted = true;
            startForCall(call);
            return;
        }
        permissionGranted = false;
        requestPermissionForAlias("nearbyDevices", call, "nearbyDevicesCompatCallback");
    }

    @PluginMethod
    public void stopDiscovery(PluginCall call) {
        discoveryRequested = false;
        permissionGranted = false;
        advertisedPakePort = 0;
        advertisedNoisePort = 0;
        stopWorker();
        call.resolve();
    }

    private synchronized String getOrCreateNodeId() throws Exception {
        // noBackupFilesDir prevents Android Auto Backup from cloning one node ID
        // onto multiple installations during device migration or restore.
        File identityFile = new File(getContext().getNoBackupFilesDir(), "p2p-node-id");
        if (identityFile.isFile() && identityFile.length() <= 64) {
            try (FileInputStream input = new FileInputStream(identityFile)) {
                byte[] bytes = new byte[64];
                int length = input.read(bytes);
                if (length > 0) {
                    try {
                        return UUID.fromString(new String(bytes, 0, length, StandardCharsets.UTF_8).trim()).toString();
                    } catch (IllegalArgumentException ignored) {
                        // Replace a corrupted local identity; it is not an authorization credential.
                    }
                }
            }
        }

        String created = UUID.randomUUID().toString();
        File temporaryFile = new File(identityFile.getParentFile(), "p2p-node-id.tmp");
        try (FileOutputStream output = new FileOutputStream(temporaryFile, false)) {
            output.write(created.getBytes(StandardCharsets.UTF_8));
            output.flush();
            output.getFD().sync();
        }
        if (identityFile.exists() && !identityFile.delete()) {
            temporaryFile.delete();
            throw new IllegalStateException("Impossible de remplacer l'identité P2P locale.");
        }
        if (!temporaryFile.renameTo(identityFile)) {
            temporaryFile.delete();
            throw new IllegalStateException("Impossible d'enregistrer l'identité P2P locale.");
        }
        return created;
    }

    private synchronized String persistNodeId(String requested) throws Exception {
        final String normalized;
        try {
            normalized = UUID.fromString(requested.trim()).toString();
        } catch (IllegalArgumentException error) {
            throw new IllegalArgumentException("L'identité P2P fournie par IndexedDB n'est pas un UUID valide.");
        }
        File identityFile = new File(getContext().getNoBackupFilesDir(), "p2p-node-id");
        File temporaryFile = new File(identityFile.getParentFile(), "p2p-node-id.tmp");
        try (FileOutputStream output = new FileOutputStream(temporaryFile, false)) {
            output.write(normalized.getBytes(StandardCharsets.UTF_8));
            output.flush();
            output.getFD().sync();
        }
        if (identityFile.exists() && !identityFile.delete()) {
            temporaryFile.delete();
            throw new IllegalStateException("Impossible de remplacer l'identité P2P locale.");
        }
        if (!temporaryFile.renameTo(identityFile)) {
            temporaryFile.delete();
            throw new IllegalStateException("Impossible d'enregistrer l'identité P2P locale.");
        }
        return normalized;
    }

    private String requiredPermissionAlias() {
        if (Build.VERSION.SDK_INT >= 37
            && getContext().getApplicationInfo().targetSdkVersion >= 37) {
            return "localNetwork";
        }
        // Android 16 normally grants local-network access to target SDK 36 apps.
        // Its opt-in compatibility restriction is handled only after a socket denial.
        return null;
    }

    private boolean hasLanPermission(String alias) {
        final String permission = "localNetwork".equals(alias)
            ? "android.permission.ACCESS_LOCAL_NETWORK"
            : Manifest.permission.NEARBY_WIFI_DEVICES;
        return getContext().checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    private void startWorker() throws Exception {
        synchronized (workerLock) {
            if (worker != null && worker.isAlive() && socket != null && !socket.isClosed()) {
                discoveryRequested = true;
                return;
            }

            InetAddress group = InetAddress.getByName(MULTICAST_GROUP);
            NetworkInterface network = findLanMulticastInterface();
            MulticastSocket newSocket = new MulticastSocket(null);
            try {
                newSocket.setReuseAddress(true);
                newSocket.bind(new InetSocketAddress(DISCOVERY_PORT));
                newSocket.setSoTimeout(RECEIVE_TIMEOUT_MS);
                newSocket.setTimeToLive(1);
                newSocket.setNetworkInterface(network);
                newSocket.joinGroup(new InetSocketAddress(group, DISCOVERY_PORT), network);
                acquireMulticastLock();

                socket = newSocket;
                discoveryRequested = true;
                long generation = ++workerGeneration;
                worker = new Thread(
                    () -> discoveryLoop(newSocket, group, generation),
                    "appointment-lan-discovery"
                );
                worker.setDaemon(true);
                worker.start();
            } catch (Exception error) {
                newSocket.close();
                releaseMulticastLock();
                throw error;
            }
        }
    }

    private NetworkInterface findLanMulticastInterface() throws Exception {
        Enumeration<NetworkInterface> interfaces = NetworkInterface.getNetworkInterfaces();
        if (interfaces == null) throw new SocketException("Aucune interface réseau disponible.");

        while (interfaces.hasMoreElements()) {
            NetworkInterface candidate = interfaces.nextElement();
            String name = candidate.getName().toLowerCase();
            if (!candidate.isUp() || candidate.isLoopback() || !candidate.supportsMulticast()
                || name.startsWith("rmnet") || name.startsWith("tun") || name.startsWith("ppp")) {
                continue;
            }
            Enumeration<InetAddress> addresses = candidate.getInetAddresses();
            while (addresses.hasMoreElements()) {
                InetAddress address = addresses.nextElement();
                if (isLanIpv4Address(address)) {
                    return candidate;
                }
            }
        }
        throw new SocketException("Aucune interface Wi-Fi ou Ethernet IPv4 compatible multicast n'est active.");
    }

    private boolean isLanIpv4Address(InetAddress address) {
        if (!(address instanceof Inet4Address)
            || address.isAnyLocalAddress()
            || address.isLoopbackAddress()
            || address.isMulticastAddress()) {
            return false;
        }
        if (address.isSiteLocalAddress() || address.isLinkLocalAddress()) return true;

        // RFC 6598 shared address space (100.64.0.0/10) is also used by
        // some local ISP/Wi-Fi networks; cellular rmnet interfaces are filtered above.
        byte[] octets = address.getAddress();
        int first = octets[0] & 0xff;
        int second = octets[1] & 0xff;
        return first == 100 && (second & 0xc0) == 0x40;
    }

    private void acquireMulticastLock() {
        WifiManager wifi = (WifiManager) getContext().getApplicationContext()
            .getSystemService(Context.WIFI_SERVICE);
        if (wifi == null) return;
        multicastLock = wifi.createMulticastLock("appointment-p2p-discovery");
        multicastLock.setReferenceCounted(false);
        multicastLock.acquire();
    }

    private void releaseMulticastLock() {
        WifiManager.MulticastLock lock = multicastLock;
        multicastLock = null;
        if (lock != null && lock.isHeld()) {
            try { lock.release(); } catch (RuntimeException ignored) { }
        }
    }

    private void discoveryLoop(MulticastSocket activeSocket, InetAddress group, long generation) {
        final byte[] receiveBuffer = new byte[MAX_PACKET_BYTES + 1];
        final Map<String, PeerSeen> lastSeen = new HashMap<>();
        long nextAnnouncement = 0L;
        String failureMessage = null;

        try {
            while (workerGeneration == generation && !activeSocket.isClosed()) {
                long now = System.currentTimeMillis();
                if (now >= nextAnnouncement) {
                    byte[] announcement = announcementBytes();
                    activeSocket.send(new DatagramPacket(
                        announcement, announcement.length, group, DISCOVERY_PORT
                    ));
                    nextAnnouncement = now + ANNOUNCE_INTERVAL_MS;
                }

                DatagramPacket incoming = new DatagramPacket(receiveBuffer, receiveBuffer.length);
                try {
                    activeSocket.receive(incoming);
                    if (incoming.getLength() > MAX_PACKET_BYTES) continue;
                    JSONObject message = new JSONObject(new String(
                        incoming.getData(), incoming.getOffset(), incoming.getLength(),
                        StandardCharsets.UTF_8
                    ));
                    if (message.optInt("protocolVersion", -1) != PROTOCOL_VERSION) continue;
                    String remoteId;
                    try {
                        remoteId = UUID.fromString(message.optString("peerId", "")).toString();
                    } catch (IllegalArgumentException invalidId) {
                        continue;
                    }
                    InetAddress remoteAddress = incoming.getAddress();
                    if (remoteId.equals(nodeId) || !isLanIpv4Address(remoteAddress)) {
                        continue;
                    }

                    int remotePakePort = message.optInt("pakePort", 0);
                    int remoteNoisePort = message.optInt("noisePort", 0);
                    if (remotePakePort < 0 || remotePakePort > 65535
                        || remoteNoisePort < 0 || remoteNoisePort > 65535
                        || ((remotePakePort == 0) != (remoteNoisePort == 0))
                        || (remotePakePort != 0 && remotePakePort == remoteNoisePort)) {
                        continue;
                    }

                    String remoteIp = remoteAddress.getHostAddress();
                    String remoteName = sanitizePeerName(message.optString("peerName", ""));
                    if (!lastSeen.containsKey(remoteId) && lastSeen.size() >= MAX_DISCOVERED_PEERS) continue;
                    long seenAt = System.currentTimeMillis();
                    PeerSeen previous = lastSeen.put(
                        remoteId,
                        new PeerSeen(remoteIp, remoteName, remotePakePort, remoteNoisePort, seenAt)
                    );
                    if (
                        previous == null
                        || !previous.address.equals(remoteIp)
                        || !previous.peerName.equals(remoteName)
                        || previous.pakePort != remotePakePort
                        || previous.noisePort != remoteNoisePort
                    ) {
                        JSObject peer = new JSObject();
                        peer.put("peerId", remoteId);
                        peer.put("peerName", remoteName);
                        peer.put("address", remoteIp);
                        peer.put("protocolVersion", PROTOCOL_VERSION);
                        if (remotePakePort != 0) {
                            peer.put("pakePort", remotePakePort);
                            peer.put("noisePort", remoteNoisePort);
                        }
                        notifyListeners("peerFound", peer);
                    }
                } catch (java.net.SocketTimeoutException timeout) {
                    // Periodic tick: send announcements and expire stale peer entries.
                } catch (org.json.JSONException malformedPacket) {
                    // Malformed or forged multicast datagrams are discarded, not fatal to discovery.
                }

                long expiryNow = System.currentTimeMillis();
                Iterator<Map.Entry<String, PeerSeen>> iterator = lastSeen.entrySet().iterator();
                while (iterator.hasNext()) {
                    Map.Entry<String, PeerSeen> peer = iterator.next();
                    if (expiryNow - peer.getValue().lastSeenAt > PEER_TIMEOUT_MS) {
                        JSObject expired = new JSObject();
                        expired.put("peerId", peer.getKey());
                        notifyListeners("peerExpired", expired);
                        iterator.remove();
                    }
                }
            }
        } catch (Exception error) {
            if (workerGeneration == generation) {
                failureMessage = error.getMessage() == null ? "Erreur socket LAN." : error.getMessage();
            }
        } finally {
            activeSocket.close();
            synchronized (workerLock) {
                // A pause/resume can replace the socket before this worker exits.
                // An obsolete worker must never release the new worker's multicast lock.
                if (socket == activeSocket) {
                    socket = null;
                    if (worker == Thread.currentThread()) worker = null;
                    releaseMulticastLock();
                }
            }
        }

        // Notify only after the failed worker has fully released its socket and lock.
        // The UI may immediately retry/request Android 16 compatibility permission.
        if (failureMessage != null && workerGeneration == generation) {
            JSObject detail = new JSObject();
            detail.put("message", failureMessage);
            notifyListeners("discoveryError", detail);
        }
    }

    private String currentPeerName() {
        String manufacturer = Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.trim();
        String model = Build.MODEL == null ? "" : Build.MODEL.trim();
        String combined = manufacturer.isEmpty() ? model : manufacturer + " " + model;
        return sanitizePeerName(combined);
    }

    private String sanitizePeerName(String value) {
        if (value == null) return "Appointment Android";
        String sanitized = value.replaceAll("\\p{Cntrl}", "").trim();
        if (sanitized.isEmpty()) return "Appointment Android";
        return sanitized.length() > 48 ? sanitized.substring(0, 48) : sanitized;
    }

    private byte[] announcementBytes() throws Exception {
        JSONObject json = new JSONObject();
        json.put("protocolVersion", PROTOCOL_VERSION);
        json.put("peerId", nodeId);
        json.put("peerName", currentPeerName());
        if (advertisedPakePort != 0 && advertisedNoisePort != 0) {
            json.put("pakePort", advertisedPakePort);
            json.put("noisePort", advertisedNoisePort);
        }
        byte[] packet = json.toString().getBytes(StandardCharsets.UTF_8);
        if (packet.length > MAX_PACKET_BYTES) throw new IllegalStateException("Annonce LAN trop volumineuse.");
        return packet;
    }

    private void stopWorker() {
        synchronized (workerLock) {
            workerGeneration++;
            MulticastSocket activeSocket = socket;
            socket = null;
            if (activeSocket != null) activeSocket.close();
            releaseMulticastLock();
        }
    }

    @Override
    protected void handleOnPause() {
        super.handleOnPause();
        if (discoveryRequested) stopWorker();
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        if (discoveryRequested && permissionGranted) {
            try {
                startWorker();
            } catch (Exception error) {
                JSObject detail = new JSObject();
                detail.put("message", error.getMessage() == null ? "Redémarrage LAN impossible." : error.getMessage());
                notifyListeners("discoveryError", detail);
            }
        }
    }

    @Override
    protected void handleOnDestroy() {
        discoveryRequested = false;
        permissionGranted = false;
        stopWorker();
        super.handleOnDestroy();
    }
}

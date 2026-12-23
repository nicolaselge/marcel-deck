// First page of the mobile app: pairs this phone with a computer and opens the deck of a paired computer.
// The native side does the work (key, sign-in, navigation): see src-tauri/src/lib.rs.
(() => {
  const invoke = window.__TAURI__?.core?.invoke;
  const $ = id => document.getElementById(id);
  const page = $('page');

  // English is the source here; the deck itself has its own translations.
  const STRINGS = {
    en: {
      locked: 'Unlock with Face ID, Touch ID or the code of the device to open {name}.',
      locked_android: 'Unlock with your fingerprint, your face or the screen lock of the device to open {name}.',
      no_key: "This device has no screen lock. Set a PIN, a pattern or a password in the device settings, then pair again.",
      help: 'Connection help', help_title: 'Reach your computer', help_same_t: 'On the same Wi‑Fi', help_same: 'Nothing to install. The device and the computer must be on the same network.', help_away_t: 'Elsewhere, or on mobile data', help_away: 'You need a private network between your two devices, for example Tailscale.', help_s1: 'Install Tailscale on the computer and on this device.', help_s2: 'Sign in to the same account on both.', help_s3: 'Forget the computer in this app if it is already listed.', help_s4: 'On the computer, show a new code and scan it.', help_note: 'Marcel Deck has no server: this device talks directly to your computer.',
      intro: 'On your computer, open Marcel Deck, then Settings, Devices, “Pair a device”.',
      device_name: 'Name of this device', scan: 'Scan the code', paste: 'Paste the link instead', link_label: 'Pairing link', target: 'This device will be paired with:', pair: 'Pair',
      computers: 'Your computers', add: 'Pair another computer', back: 'Back',
      tagline: 'Your sessions, from this device.', connecting: 'Connecting to {name}…', pairing: 'Pairing…',
      unreachable: '{name} does not answer. Check that the computer is on, that remote access is on, and that this device is on the same network or the same private network (VPN).',
      unreachable_any: 'The computer does not answer. Check that this device is on the same network or the same private network (VPN).',
      refused: '{name} no longer knows this device. Forget it here, then pair again.',
      bad_link: 'This is not a Marcel Deck pairing link.',
      pair_failed: 'The pairing failed. A code works once, for 5 minutes: show a new one on the computer.',
      wait_accept: 'Accept on your computer', declined: 'The computer refused this device.',
      no_camera: 'The camera is not available. Paste the link instead.',
      forget: 'Forget {name}', sure: 'Forget?', error: 'Something went wrong: {detail}',
    },
    fr: {
      locked: 'Déverrouillez avec Face ID, Touch ID ou le code de l\'appareil pour ouvrir {name}.',
      locked_android: 'Déverrouillez avec votre empreinte, votre visage ou le verrouillage de l\'écran pour ouvrir {name}.',
      no_key: "Cet appareil n'a pas de verrouillage d'écran. Réglez un code, un schéma ou un mot de passe dans les réglages de l'appareil, puis appairez de nouveau.",
      help: 'Aide à la connexion', help_title: 'Joindre votre ordinateur', help_same_t: 'Sur le même Wi‑Fi', help_same: 'Rien à installer. L\'appareil et l\'ordinateur doivent être sur le même réseau.', help_away_t: 'Ailleurs, ou en 4G/5G', help_away: 'Il faut un réseau privé entre vos deux appareils, par exemple Tailscale.', help_s1: 'Installez Tailscale sur l\'ordinateur et sur cet appareil.', help_s2: 'Connectez-vous au même compte sur les deux.', help_s3: 'Oubliez l\'ordinateur dans cette app s\'il y est déjà.', help_s4: 'Sur l\'ordinateur, affichez un nouveau code et scannez-le.', help_note: 'Marcel Deck n\'a aucun serveur\u00A0: cet appareil parle directement à votre ordinateur.',
      intro: 'Sur votre ordinateur, ouvrez Marcel Deck, puis Réglages, Appareils, «\u00A0Appairer un appareil\u00A0».',
      device_name: 'Nom de cet appareil', scan: 'Scanner le code', paste: 'Coller le lien à la place', link_label: "Lien d'appairage", target: 'Cet appareil sera appairé avec :', pair: 'Appairer',
      computers: 'Vos ordinateurs', add: 'Appairer un autre ordinateur', back: 'Retour',
      tagline: 'Vos sessions, depuis cet appareil.', connecting: 'Connexion à {name}…', pairing: 'Appairage…',
      unreachable: "{name} ne répond pas. Vérifiez que l'ordinateur est allumé, que l'accès à distance est actif et que cet appareil est sur le même réseau ou le même réseau privé (VPN).",
      unreachable_any: "L'ordinateur ne répond pas. Vérifiez que cet appareil est sur le même réseau ou le même réseau privé (VPN).",
      refused: '{name} ne connaît plus cet appareil. Oubliez-le ici, puis appairez de nouveau.',
      bad_link: "Ce n'est pas un lien d'appairage Marcel Deck.",
      pair_failed: "L'appairage a échoué. Un code sert une seule fois, pendant 5 minutes\u00A0: affichez-en un nouveau sur l'ordinateur.",
      wait_accept: "Acceptez sur l'ordinateur", declined: "L'ordinateur a refusé cet appareil.",
      no_camera: "L'appareil photo n'est pas disponible. Collez le lien à la place.",
      forget: 'Oublier {name}', sure: 'Oublier\u00A0?', error: 'Une erreur est survenue\u00A0: {detail}',
    },
    de: {
      locked: 'Entsperre mit Face ID, Touch ID oder dem Code des Geräts, um {name} zu öffnen.',
      locked_android: 'Entsperre mit deinem Fingerabdruck, deinem Gesicht oder der Displaysperre, um {name} zu öffnen.',
      no_key: "Dieses Gerät hat keine Displaysperre. Richte in den Geräteeinstellungen eine PIN, ein Muster oder ein Passwort ein und kopple dann neu.",
      help: 'Hilfe zur Verbindung', help_title: 'Deinen Computer erreichen', help_same_t: 'Im selben WLAN', help_same: 'Nichts zu installieren. Gerät und Computer müssen im selben Netzwerk sein.', help_away_t: 'Unterwegs oder mit mobilen Daten', help_away: 'Du brauchst ein privates Netzwerk zwischen deinen beiden Geräten, zum Beispiel Tailscale.', help_s1: 'Installiere Tailscale auf dem Computer und auf diesem Gerät.', help_s2: 'Melde dich auf beiden mit demselben Konto an.', help_s3: 'Vergiss den Computer in dieser App, falls er schon in der Liste steht.', help_s4: 'Zeige auf dem Computer einen neuen Code an und scanne ihn.', help_note: 'Marcel Deck hat keinen Server: Dieses Gerät spricht direkt mit deinem Computer.',
      intro: 'Öffne Marcel Deck auf deinem Computer, dann Einstellungen, Geräte, „Gerät koppeln“.',
      device_name: 'Name dieses Geräts', scan: 'Code scannen', paste: 'Stattdessen den Link einfügen', link_label: 'Kopplungslink', target: 'Dieses Gerät wird gekoppelt mit:', pair: 'Koppeln',
      computers: 'Deine Computer', add: 'Weiteren Computer koppeln', back: 'Zurück',
      tagline: 'Deine Sitzungen, von diesem Gerät aus.', connecting: 'Verbindung zu {name}…', pairing: 'Kopplung…',
      unreachable: '{name} antwortet nicht. Prüfe, ob der Computer eingeschaltet ist, der Fernzugriff aktiv ist und dieses Gerät im selben Netzwerk oder im selben privaten Netzwerk (VPN) ist.',
      unreachable_any: 'Der Computer antwortet nicht. Prüfe, ob dieses Gerät im selben Netzwerk oder im selben privaten Netzwerk (VPN) ist.',
      refused: '{name} kennt dieses Gerät nicht mehr. Vergiss ihn hier und kopple dann neu.',
      bad_link: 'Das ist kein Kopplungslink von Marcel Deck.',
      pair_failed: 'Die Kopplung ist fehlgeschlagen. Ein Code gilt einmal, 5 Minuten lang: Zeige auf dem Computer einen neuen an.',
      wait_accept: 'Auf dem Computer akzeptieren', declined: 'Der Computer hat dieses Gerät abgelehnt.',
      no_camera: 'Die Kamera ist nicht verfügbar. Füge stattdessen den Link ein.',
      forget: '{name} vergessen', sure: 'Vergessen?', error: 'Ein Fehler ist aufgetreten: {detail}',
    },
    es: {
      locked: 'Desbloquea con Face ID, Touch ID o el código del dispositivo para abrir {name}.',
      locked_android: 'Desbloquea con tu huella, tu cara o el bloqueo de pantalla para abrir {name}.',
      no_key: "Este dispositivo no tiene bloqueo de pantalla. Configura un PIN, un patrón o una contraseña en los ajustes del dispositivo y vincúlalo de nuevo.",
      help: 'Ayuda para conectar', help_title: 'Llegar a tu equipo', help_same_t: 'En la misma Wi‑Fi', help_same: 'No hay nada que instalar. El dispositivo y el equipo deben estar en la misma red.', help_away_t: 'En otro lugar o con datos móviles', help_away: 'Necesitas una red privada entre tus dos dispositivos, por ejemplo Tailscale.', help_s1: 'Instala Tailscale en el equipo y en este dispositivo.', help_s2: 'Inicia sesión con la misma cuenta en los dos.', help_s3: 'Olvida el equipo en esta app si ya está en la lista.', help_s4: 'En el equipo, muestra un código nuevo y escanéalo.', help_note: 'Marcel Deck no tiene servidor: este dispositivo habla directamente con tu equipo.',
      intro: 'En tu equipo, abre Marcel Deck, luego Ajustes, Dispositivos, «Vincular un dispositivo».',
      device_name: 'Nombre de este dispositivo', scan: 'Escanear el código', paste: 'Pegar el enlace en su lugar', link_label: 'Enlace de vinculación', target: 'Este dispositivo se vinculará con:', pair: 'Vincular',
      computers: 'Tus equipos', add: 'Vincular otro equipo', back: 'Volver',
      tagline: 'Tus sesiones, desde este dispositivo.', connecting: 'Conectando con {name}…', pairing: 'Vinculando…',
      unreachable: '{name} no responde. Comprueba que el equipo está encendido, que el acceso remoto está activo y que este dispositivo está en la misma red o en la misma red privada (VPN).',
      unreachable_any: 'El equipo no responde. Comprueba que este dispositivo está en la misma red o en la misma red privada (VPN).',
      refused: '{name} ya no conoce este dispositivo. Olvídalo aquí y vincúlalo de nuevo.',
      bad_link: 'Esto no es un enlace de vinculación de Marcel Deck.',
      pair_failed: 'La vinculación ha fallado. Un código sirve una vez, durante 5 minutos: muestra uno nuevo en el equipo.',
      wait_accept: 'Acepta en el ordenador', declined: 'El ordenador ha rechazado este dispositivo.',
      no_camera: 'La cámara no está disponible. Pega el enlace en su lugar.',
      forget: 'Olvidar {name}', sure: '¿Olvidar?', error: 'Se ha producido un error: {detail}',
    },
    it: {
      locked: 'Sblocca con Face ID, Touch ID o il codice del dispositivo per aprire {name}.',
      locked_android: 'Sblocca con l\'impronta, il volto o il blocco schermo per aprire {name}.',
      no_key: "Questo dispositivo non ha il blocco schermo. Imposta un PIN, una sequenza o una password nelle impostazioni del dispositivo, poi associalo di nuovo.",
      help: 'Aiuto per la connessione', help_title: 'Raggiungere il tuo computer', help_same_t: 'Sulla stessa Wi‑Fi', help_same: 'Niente da installare. Il dispositivo e il computer devono essere sulla stessa rete.', help_away_t: 'Altrove o con i dati mobili', help_away: 'Serve una rete privata tra i tuoi due dispositivi, per esempio Tailscale.', help_s1: 'Installa Tailscale sul computer e su questo dispositivo.', help_s2: 'Accedi con lo stesso account su entrambi.', help_s3: 'Dimentica il computer in questa app se è già nell\'elenco.', help_s4: 'Sul computer, mostra un nuovo codice e scansionalo.', help_note: 'Marcel Deck non ha server: questo dispositivo parla direttamente con il tuo computer.',
      intro: 'Sul tuo computer, apri Marcel Deck, poi Impostazioni, Dispositivi, «Associa un dispositivo».',
      device_name: 'Nome di questo dispositivo', scan: 'Scansiona il codice', paste: 'Incolla invece il link', link_label: 'Link di associazione', target: 'Questo dispositivo verrà associato a:', pair: 'Associa',
      computers: 'I tuoi computer', add: 'Associa un altro computer', back: 'Indietro',
      tagline: 'Le tue sessioni, da questo dispositivo.', connecting: 'Connessione a {name}…', pairing: 'Associazione…',
      unreachable: "{name} non risponde. Controlla che il computer sia acceso, che l'accesso remoto sia attivo e che questo dispositivo sia sulla stessa rete o sulla stessa rete privata (VPN).",
      unreachable_any: 'Il computer non risponde. Controlla che questo dispositivo sia sulla stessa rete o sulla stessa rete privata (VPN).',
      refused: '{name} non conosce più questo dispositivo. Dimenticalo qui, poi associalo di nuovo.',
      bad_link: 'Questo non è un link di associazione di Marcel Deck.',
      pair_failed: "L'associazione non è riuscita. Un codice vale una volta, per 5 minuti: mostrane uno nuovo sul computer.",
      wait_accept: 'Accetta sul computer', declined: 'Il computer ha rifiutato questo dispositivo.',
      no_camera: 'La fotocamera non è disponibile. Incolla invece il link.',
      forget: 'Dimentica {name}', sure: 'Dimenticare?', error: 'Si è verificato un errore: {detail}',
    },
    nl: {
      locked: 'Ontgrendel met Face ID, Touch ID of de code van het apparaat om {name} te openen.',
      locked_android: 'Ontgrendel met je vingerafdruk, je gezicht of de schermvergrendeling om {name} te openen.',
      no_key: "Dit apparaat heeft geen schermvergrendeling. Stel een pincode, patroon of wachtwoord in bij de apparaatinstellingen en koppel dan opnieuw.",
      help: 'Hulp bij verbinden', help_title: 'Je computer bereiken', help_same_t: 'Op dezelfde wifi', help_same: 'Niets te installeren. Het apparaat en de computer moeten op hetzelfde netwerk zitten.', help_away_t: 'Ergens anders of via mobiele data', help_away: 'Je hebt een privénetwerk tussen je twee apparaten nodig, bijvoorbeeld Tailscale.', help_s1: 'Installeer Tailscale op de computer en op dit apparaat.', help_s2: 'Log op beide in met hetzelfde account.', help_s3: 'Vergeet de computer in deze app als hij al in de lijst staat.', help_s4: 'Toon op de computer een nieuwe code en scan die.', help_note: 'Marcel Deck heeft geen server: dit apparaat praat rechtstreeks met je computer.',
      intro: 'Open Marcel Deck op je computer, dan Instellingen, Apparaten, “Een apparaat koppelen”.',
      device_name: 'Naam van dit apparaat', scan: 'Code scannen', paste: 'In plaats daarvan de link plakken', link_label: 'Koppellink', target: 'Dit apparaat wordt gekoppeld met:', pair: 'Koppelen',
      computers: 'Je computers', add: 'Nog een computer koppelen', back: 'Terug',
      tagline: 'Je sessies, vanaf dit apparaat.', connecting: 'Verbinden met {name}…', pairing: 'Koppelen…',
      unreachable: '{name} antwoordt niet. Controleer of de computer aan staat, of toegang op afstand aan staat en of dit apparaat op hetzelfde netwerk of hetzelfde privénetwerk (VPN) zit.',
      unreachable_any: 'De computer antwoordt niet. Controleer of dit apparaat op hetzelfde netwerk of hetzelfde privénetwerk (VPN) zit.',
      refused: '{name} kent dit apparaat niet meer. Vergeet hem hier en koppel dan opnieuw.',
      bad_link: 'Dit is geen koppellink van Marcel Deck.',
      pair_failed: 'Het koppelen is mislukt. Een code werkt één keer, 5 minuten lang: toon een nieuwe op de computer.',
      wait_accept: 'Accepteer op de computer', declined: 'De computer heeft dit apparaat geweigerd.',
      no_camera: 'De camera is niet beschikbaar. Plak in plaats daarvan de link.',
      forget: '{name} vergeten', sure: 'Vergeten?', error: 'Er ging iets mis: {detail}',
    },
    pt: {
      locked: 'Desbloqueie com Face ID, Touch ID ou o código do dispositivo para abrir {name}.',
      locked_android: 'Desbloqueie com sua digital, seu rosto ou o bloqueio de tela para abrir {name}.',
      no_key: "Este dispositivo não tem bloqueio de tela. Defina um PIN, um padrão ou uma senha nas configurações do dispositivo e pareie de novo.",
      help: 'Ajuda para conectar', help_title: 'Alcançar seu computador', help_same_t: 'No mesmo Wi‑Fi', help_same: 'Nada para instalar. O dispositivo e o computador precisam estar na mesma rede.', help_away_t: 'Em outro lugar ou com dados móveis', help_away: 'É preciso uma rede privada entre seus dois dispositivos, por exemplo o Tailscale.', help_s1: 'Instale o Tailscale no computador e neste dispositivo.', help_s2: 'Entre com a mesma conta nos dois.', help_s3: 'Esqueça o computador neste app se ele já estiver na lista.', help_s4: 'No computador, mostre um novo código e escaneie.', help_note: 'O Marcel Deck não tem servidor: este dispositivo fala diretamente com seu computador.',
      intro: 'No seu computador, abra o Marcel Deck, depois Ajustes, Dispositivos, “Parear um dispositivo”.',
      device_name: 'Nome deste dispositivo', scan: 'Escanear o código', paste: 'Colar o link em vez disso', link_label: 'Link de pareamento', target: 'Este dispositivo será pareado com:', pair: 'Parear',
      computers: 'Seus computadores', add: 'Parear outro computador', back: 'Voltar',
      tagline: 'Suas sessões, neste dispositivo.', connecting: 'Conectando a {name}…', pairing: 'Pareando…',
      unreachable: '{name} não responde. Verifique se o computador está ligado, se o acesso remoto está ativo e se este dispositivo está na mesma rede ou na mesma rede privada (VPN).',
      unreachable_any: 'O computador não responde. Verifique se este dispositivo está na mesma rede ou na mesma rede privada (VPN).',
      refused: '{name} não conhece mais este dispositivo. Esqueça-o aqui e pareie de novo.',
      bad_link: 'Isto não é um link de pareamento do Marcel Deck.',
      pair_failed: 'O pareamento falhou. Um código vale uma vez, por 5 minutos: mostre um novo no computador.',
      wait_accept: 'Aceite no computador', declined: 'O computador recusou este dispositivo.',
      no_camera: 'A câmera não está disponível. Cole o link em vez disso.',
      forget: 'Esquecer {name}', sure: 'Esquecer?', error: 'Ocorreu um erro: {detail}',
    },
    ja: {
      locked: '{name} を開くには、Face ID、Touch ID、またはデバイスのパスコードでロックを解除してください。',
      locked_android: '{name} を開くには、指紋、顔、または画面ロックでロックを解除してください。',
      no_key: "このデバイスには画面ロックがありません。デバイスの設定で PIN、パターン、またはパスワードを設定してから、もう一度ペアリングしてください。",
      help: '接続のヘルプ', help_title: 'コンピュータに接続する', help_same_t: '同じ Wi‑Fi の場合', help_same: 'インストールは不要です。デバイスとコンピュータが同じネットワークにある必要があります。', help_away_t: '外出先やモバイル通信の場合', help_away: '2 台のデバイスの間にプライベートネットワークが必要です。たとえば Tailscale です。', help_s1: 'コンピュータとこのデバイスに Tailscale をインストールします。', help_s2: '両方で同じアカウントにサインインします。', help_s3: 'コンピュータがすでに一覧にある場合は、このアプリで削除します。', help_s4: 'コンピュータで新しいコードを表示し、スキャンします。', help_note: 'Marcel Deck にサーバーはありません。このデバイスはコンピュータと直接通信します。',
      intro: 'コンピュータで Marcel Deck を開き、設定、デバイス、「デバイスをペアリング」の順に進みます。',
      device_name: 'このデバイスの名前', scan: 'コードをスキャン', paste: '代わりにリンクを貼り付ける', link_label: 'ペアリングリンク', target: 'このデバイスのペアリング先:', pair: 'ペアリング',
      computers: 'コンピュータ', add: '別のコンピュータをペアリング', back: '戻る',
      tagline: 'このデバイスからセッションを操作。', connecting: '{name} に接続中…', pairing: 'ペアリング中…',
      unreachable: '{name} が応答しません。コンピュータの電源、リモートアクセスの設定、このデバイスが同じネットワークまたは同じプライベートネットワーク(VPN)にあることを確認してください。',
      unreachable_any: 'コンピュータが応答しません。このデバイスが同じネットワークまたは同じプライベートネットワーク(VPN)にあることを確認してください。',
      refused: '{name} はこのデバイスを認識していません。ここで削除してから、もう一度ペアリングしてください。',
      bad_link: 'これは Marcel Deck のペアリングリンクではありません。',
      pair_failed: 'ペアリングに失敗しました。コードは 1 回のみ、5 分間有効です。コンピュータで新しいコードを表示してください。',
      wait_accept: 'コンピュータで承認してください', declined: 'コンピュータがこのデバイスを拒否しました。',
      no_camera: 'カメラを使用できません。代わりにリンクを貼り付けてください。',
      forget: '{name} を削除', sure: '削除しますか?', error: 'エラーが発生しました: {detail}',
    },
    ko: {
      locked: '{name}을(를) 열려면 Face ID, Touch ID 또는 기기 암호로 잠금을 해제하세요.',
      locked_android: '{name}을(를) 열려면 지문, 얼굴 또는 화면 잠금으로 잠금을 해제하세요.',
      no_key: "이 기기에는 화면 잠금이 없습니다. 기기 설정에서 PIN, 패턴 또는 비밀번호를 설정한 뒤 다시 페어링하세요.",
      help: '연결 도움말', help_title: '컴퓨터에 연결하기', help_same_t: '같은 Wi‑Fi에서', help_same: '설치할 것이 없습니다. 기기와 컴퓨터가 같은 네트워크에 있어야 합니다.', help_away_t: '다른 곳이나 모바일 데이터에서', help_away: '두 기기 사이에 사설 네트워크가 필요합니다. 예: Tailscale.', help_s1: '컴퓨터와 이 기기에 Tailscale을 설치하세요.', help_s2: '두 기기에서 같은 계정으로 로그인하세요.', help_s3: '컴퓨터가 이미 목록에 있으면 이 앱에서 삭제하세요.', help_s4: '컴퓨터에서 새 코드를 표시하고 스캔하세요.', help_note: 'Marcel Deck에는 서버가 없습니다. 이 기기는 컴퓨터와 직접 통신합니다.',
      intro: '컴퓨터에서 Marcel Deck을 열고 설정, 기기, “기기 페어링”을 차례로 선택하세요.',
      device_name: '이 기기의 이름', scan: '코드 스캔', paste: '대신 링크 붙여넣기', link_label: '페어링 링크', target: '이 기기를 다음과 페어링합니다:', pair: '페어링',
      computers: '내 컴퓨터', add: '다른 컴퓨터 페어링', back: '뒤로',
      tagline: '이 기기에서 세션을 확인하세요.', connecting: '{name}에 연결하는 중…', pairing: '페어링하는 중…',
      unreachable: '{name}이(가) 응답하지 않습니다. 컴퓨터가 켜져 있는지, 원격 접속이 켜져 있는지, 이 기기가 같은 네트워크 또는 같은 사설 네트워크(VPN)에 있는지 확인하세요.',
      unreachable_any: '컴퓨터가 응답하지 않습니다. 이 기기가 같은 네트워크 또는 같은 사설 네트워크(VPN)에 있는지 확인하세요.',
      refused: '{name}이(가) 이 기기를 더 이상 알지 못합니다. 여기에서 삭제한 뒤 다시 페어링하세요.',
      bad_link: 'Marcel Deck 페어링 링크가 아닙니다.',
      pair_failed: '페어링에 실패했습니다. 코드는 한 번만, 5분 동안 유효합니다. 컴퓨터에서 새 코드를 표시하세요.',
      wait_accept: '컴퓨터에서 수락하세요', declined: '컴퓨터가 이 기기를 거부했습니다.',
      no_camera: '카메라를 사용할 수 없습니다. 대신 링크를 붙여넣으세요.',
      forget: '{name} 삭제', sure: '삭제할까요?', error: '오류가 발생했습니다: {detail}',
    },
    zh: {
      locked: '请使用面容 ID、触控 ID 或设备密码解锁,以打开 {name}。',
      locked_android: '请使用指纹、面部或屏幕锁解锁,以打开 {name}。',
      no_key: "这台设备没有屏幕锁。请在设备设置中设置 PIN、图案或密码,然后重新配对。",
      help: '连接帮助', help_title: '连接到你的电脑', help_same_t: '在同一个 Wi‑Fi 下', help_same: '无需安装任何东西。设备和电脑必须在同一网络。', help_away_t: '在其他地方或使用移动数据', help_away: '两台设备之间需要一个专用网络,例如 Tailscale。', help_s1: '在电脑和这台设备上安装 Tailscale。', help_s2: '在两台设备上登录同一个账号。', help_s3: '如果电脑已在列表中,请先在此应用中移除它。', help_s4: '在电脑上显示新的代码并扫描。', help_note: 'Marcel Deck 没有服务器:这台设备直接与你的电脑通信。',
      intro: '在电脑上打开 Marcel Deck,然后依次进入设置、设备、“配对设备”。',
      device_name: '这台设备的名称', scan: '扫描二维码', paste: '改为粘贴链接', link_label: '配对链接', target: '这台设备将与以下电脑配对:', pair: '配对',
      computers: '你的电脑', add: '配对另一台电脑', back: '返回',
      tagline: '在这台设备上查看你的会话。', connecting: '正在连接 {name}…', pairing: '正在配对…',
      unreachable: '{name} 没有响应。请检查电脑是否开机、远程访问是否开启,以及这台设备是否在同一网络或同一专用网络(VPN)。',
      unreachable_any: '电脑没有响应。请检查这台设备是否在同一网络或同一专用网络(VPN)。',
      refused: '{name} 已不认识这台设备。请在这里忘记它,然后重新配对。',
      bad_link: '这不是 Marcel Deck 的配对链接。',
      pair_failed: '配对失败。配对码只能使用一次,5 分钟内有效:请在电脑上显示新的配对码。',
      wait_accept: '请在电脑上接受', declined: '电脑拒绝了此设备。',
      no_camera: '相机不可用。请改为粘贴链接。',
      forget: '忘记 {name}', sure: '忘记?', error: '出错了:{detail}',
    },
  };
  const lang = (navigator.language || 'en').slice(0, 2).toLowerCase();
  const S = STRINGS[lang] || STRINGS.en;
  const t = (key, vars = {}) => (S[key] || STRINGS.en[key] || key).replace(/\{(\w+)\}/g, (m, k) => vars[k] ?? m);
  document.documentElement.lang = STRINGS[lang] ? lang : 'en';

  const TRASH = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1l1-12M9 7V4h6v3"/></svg>';
  const PC = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/></svg>';
  let computers = [];

  // While the app works, the planets turn faster; the change of speed is smooth, no planet jumps.
  const pace = rate => { for (const a of page.querySelector('.sky').getAnimations?.({ subtree: true }) || []) a.updatePlaybackRate(rate); };
  const busy = text => { page.toggleAttribute('data-busy', !!text); pace(text ? 5 : 1); $('status').textContent = text || t('tagline'); if (!text) page.querySelector('li[data-going]')?.removeAttribute('data-going'); for (const b of page.querySelectorAll('button')) b.disabled = !!text; };
  // `net`: the computer did not answer, so the way to the guide stands out.
  const fail = (text, net) => { $('error').textContent = text; $('error').hidden = !text; $('help').toggleAttribute('data-hint', !!net); };
  const lost = e => String(e?.message || e) === 'unreachable';
  // The native side answers with a short word; anything else is an unexpected error, shown as it is.
  const say = (err, name) => {
    const code = String(err?.message || err);
    if (code === 'unreachable') return name ? t('unreachable', { name }) : t('unreachable_any');
    if (code === 'refused') return t('refused', { name: name || '' }).trim();
    if (code === 'locked') return t(/Android/.test(navigator.userAgent) ? 'locked_android' : 'locked', { name: name || '' });
    if (code === 'no-key') return t('no_key');
    if (code === 'bad-link') return t('bad_link');
    if (code === 'pair-failed') return t('pair_failed');
    if (code === 'pair-declined') return t('declined');
    return t('error', { detail: code });
  };

  function show(view) {
    page.dataset.view = view;
    $('back').hidden = view !== 'pair' || !computers.length;
    $('pasteBox').hidden = true; $('showPaste').hidden = false;
  }

  function paint() {
    const ul = $('computers');
    ul.textContent = '';
    for (const c of computers) {
      const li = document.createElement('li');
      const open = document.createElement('button'); open.type = 'button'; open.className = 'open';
      open.innerHTML = `<span class="pc">${PC}</span><span class="who"><b></b><small></small></span>`;
      open.querySelector('b').textContent = c.name;
      // The first address, and how many others the app will try.
      const urls = c.urls.map(u => u.replace(/^https?:\/\//, ''));
      open.querySelector('small').textContent = urls[0] + (urls.length > 1 ? ` · +${urls.length - 1}` : '');
      open.onclick = () => connect(c, li);
      const forget = document.createElement('button'); forget.type = 'button'; forget.className = 'forget';
      forget.innerHTML = TRASH; forget.setAttribute('aria-label', t('forget', { name: c.name }));
      // Two taps: the first one asks, the second one forgets.
      forget.onclick = async () => {
        if (!forget.hasAttribute('data-sure')) { forget.setAttribute('data-sure', ''); forget.textContent = t('sure'); setTimeout(() => { if (forget.isConnected) { forget.removeAttribute('data-sure'); forget.innerHTML = TRASH; } }, 4000); return; }
        computers = await invoke('shell_forget', { id: c.id }); fail(''); paint(); if (!computers.length) show('pair');
      };
      li.append(open, forget); ul.append(li);
    }
  }

  async function connect(c, li) {
    fail(''); busy(t('connecting', { name: c.name })); li?.setAttribute('data-going', '');
    try { await invoke('shell_open', { id: c.id }); }   // the native side loads the deck: this page goes away
    catch (e) { busy(''); fail(say(e, c.name), lost(e)); }
  }

  // While the computer waits for its owner, this phone shows the same six digits as the computer (worked out from its own key).
  const showDigits = digits => { const d = $('digits'); d.textContent = digits ? `${digits.slice(0, 3)} ${digits.slice(3)}` : ''; d.hidden = !digits; if (digits) busy(t('wait_accept')); };
  async function pair(link) {
    fail(''); busy(t('pairing'));
    const off = await window.__TAURI__?.event?.listen('pair-digits', e => showDigits(String(e.payload).replace(/\D/g, '').slice(0, 6)));
    try {
      const c = await invoke('shell_pair', { link, deviceName: $('deviceName').value });
      showDigits('');
      computers.push(c); paint(); show('list');
      await connect(c, $('computers').lastElementChild);
    } catch (e) { busy(''); fail(say(e), lost(e)); }
    finally { off?.(); showDigits(''); }
  }

  // What a pairing link says, read here only to show it: the name of the computer and where it answers.
  // The user sees whom the phone is about to trust before "Pair"; the native side reads the link again itself.
  function target(link) {
    try {
      const data = String(link).trim().replace(/^marceldeck:\/\/pair#/, '').replace(/-/g, '+').replace(/_/g, '/');
      const card = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0))));
      const hosts = (Array.isArray(card.urls) ? card.urls : []).slice(0, 8).map(u => new URL(u)).filter(u => /^https?:$/.test(u.protocol)).map(u => u.host);
      return hosts.length ? { name: String(card.name || '').slice(0, 80), hosts } : null;
    } catch { return null; }
  }
  function showTarget() {
    const c = target($('link').value);
    $('target').hidden = !c;
    if (c) { $('targetName').textContent = c.name || c.hosts[0]; $('targetUrls').textContent = c.hosts.join('\n'); }
  }
  // A link came in (scanned, or opened from outside): it is shown, and the user confirms with "Pair".
  function offer(link) { show('pair'); $('pasteBox').hidden = false; $('showPaste').hidden = true; $('link').value = link; showTarget(); $('pairLink').focus(); }

  async function scan() {
    fail('');
    try {
      await invoke('plugin:barcode-scanner|request_permissions');
      const found = await invoke('plugin:barcode-scanner|scan', { formats: ['QR_CODE'], windowed: false });
      if (found?.content) offer(found.content);
    } catch { $('pasteBox').hidden = false; $('showPaste').hidden = true; fail(t('no_camera')); }
  }

  async function start() {
    $('intro').textContent = t('intro');
    $('deviceNameLabel').textContent = t('device_name');
    $('deviceName').value = /iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1) ? 'iPad' : /iPhone/.test(navigator.userAgent) ? 'iPhone' : /Android/.test(navigator.userAgent) ? 'Android' : 'Phone';
    $('scanLabel').textContent = t('scan'); $('scan').onclick = scan;
    $('showPaste').textContent = t('paste'); $('showPaste').onclick = () => { $('pasteBox').hidden = false; $('showPaste').hidden = true; $('link').focus(); };
    $('linkLabel').textContent = t('link_label');
    $('targetLabel').textContent = t('target'); $('link').oninput = showTarget;
    $('pairLink').textContent = t('pair'); $('pairLink').onclick = () => pair($('link').value);
    $('listTitle').textContent = t('computers');
    $('add').textContent = t('add'); $('add').onclick = () => { fail(''); show('pair'); };
    $('back').textContent = t('back'); $('back').onclick = () => { fail(''); show('list'); };
    $('status').textContent = t('tagline');
    // The guide: when the phone can reach the computer, and what to install when it cannot.
    let from = 'pair';
    $('help').textContent = t('help'); $('help').onclick = () => { from = page.dataset.view; page.dataset.view = 'guide'; $('guide_title').focus(); };
    $('guideBack').textContent = t('back'); $('guideBack').onclick = () => { page.dataset.view = from; $('help').focus(); };
    // The back button of Android (scripts/android-patch.mjs): leave the guide, or the pairing page for the list.
    // False when there is nothing to leave: the app then goes to the background.
    window.__marcelDeckBack = () => {
      if (page.dataset.view === 'guide') { $('guideBack').click(); return true; }
      if (!$('back').hidden) { $('back').click(); return true; }
      return false;
    };
    for (const k of ['title', 'same_t', 'same', 'away_t', 'away', 's1', 's2', 's3', 's4', 'note']) $('guide_' + k).textContent = t('help_' + k);
    if (!invoke) return fail(t('error', { detail: 'no native side' }));
    computers = await invoke('shell_state');
    paint();
    // A pairing link opened the app: show it, the user confirms with "Pair".
    const link = await invoke('shell_pending');
    if (link) { offer(link); return; }
    show(computers.length ? 'list' : 'pair');
    // The deck lost its computer (the phone changed network): go back to it, by whichever of its addresses answers now.
    const again = new URLSearchParams(location.search).get('reconnect');
    const back = again && computers.findIndex(c => c.id === again);
    if (back >= 0) return connect(computers[back], $('computers').children[back]);
    // One computer: go straight to it, unless the user just signed out of it or asked for this page.
    if (computers.length === 1 && !['?out', '?switch'].includes(location.search)) connect(computers[0], $('computers').firstElementChild);
  }
  start().catch(e => fail(String(e?.message || e)));
})();

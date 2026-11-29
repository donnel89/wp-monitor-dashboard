<?php
/**
 * Public REST endpoints for the widget: chat turns and behavior events.
 * No nonce (cached pages would break it); protected by origin check and rate limits.
 */

defined( 'ABSPATH' ) || exit;

class AISR_REST {

	const NS = 'aisr/v1';

	const EVENT_TYPES = array( 'visit', 'shown', 'dismissed', 'opened', 'clicked', 'add_to_cart', 'coupon_applied' );

	public static function init(): void {
		add_action( 'rest_api_init', array( __CLASS__, 'routes' ) );
	}

	public static function routes(): void {
		register_rest_route(
			self::NS,
			'/chat',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'chat' ),
				'permission_callback' => array( __CLASS__, 'public_permission' ),
			)
		);
		register_rest_route(
			self::NS,
			'/sheet',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'sheet' ),
				'permission_callback' => array( __CLASS__, 'public_permission' ),
			)
		);
		register_rest_route(
			self::NS,
			'/feedback',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'feedback' ),
				'permission_callback' => array( __CLASS__, 'public_permission' ),
			)
		);
		register_rest_route(
			self::NS,
			'/voice',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'voice' ),
				'permission_callback' => array( __CLASS__, 'public_permission' ),
			)
		);
		register_rest_route(
			self::NS,
			'/event',
			array(
				'methods'             => 'POST',
				'callback'            => array( __CLASS__, 'event' ),
				'permission_callback' => array( __CLASS__, 'public_permission' ),
			)
		);
	}

	/** Same-origin requests only (browsers always send Origin on cross-site POSTs). */
	public static function public_permission( WP_REST_Request $req ): bool {
		$origin = $req->get_header( 'origin' );
		if ( ! $origin ) {
			return true;
		}
		$allowed = array_filter( array( wp_parse_url( home_url(), PHP_URL_HOST ), wp_parse_url( site_url(), PHP_URL_HOST ) ) );
		return in_array( wp_parse_url( $origin, PHP_URL_HOST ), $allowed, true );
	}

	private static function rate_limited( string $bucket, int $max, int $window ): bool {
		if ( current_user_can( 'manage_woocommerce' ) ) {
			return false; // Shop managers testing the bot are not limited.
		}
		$ip  = (string) ( $_SERVER['REMOTE_ADDR'] ?? '' ); // phpcs:ignore WordPress.Security.ValidatedSanitizedInput
		// The epoch lets the dashboard reset every counter at once (also when transients live in an object cache).
		$key = 'aisr_rl_' . $bucket . '_' . md5( $ip . wp_salt( 'nonce' ) . '|' . (int) get_option( 'aisr_rl_epoch', 0 ) );
		$n   = (int) get_transient( $key );
		if ( $n >= $max ) {
			return true;
		}
		set_transient( $key, $n + 1, $window );
		return false;
	}

	private static function clean_page( $page ): array {
		$page = is_array( $page ) ? $page : array();
		return array(
			'type'       => sanitize_key( (string) ( $page['type'] ?? 'other' ) ),
			'product_id' => absint( $page['product_id'] ?? 0 ),
			'title'      => sanitize_text_field( (string) ( $page['title'] ?? '' ) ),
			'viewed'     => array_slice( array_map( 'absint', (array) ( $page['viewed'] ?? array() ) ), 0, 6 ),
			'order_items' => mb_substr( sanitize_text_field( (string) ( $page['order_items'] ?? '' ) ), 0, 200 ),
			'category'   => mb_substr( sanitize_text_field( (string) ( $page['category'] ?? '' ) ), 0, 80 ),
			'workshop'   => ! empty( $page['workshop'] ),
		);
	}

	private static function clean_group( $grp ): string {
		return 'control' === $grp ? 'control' : 'test';
	}

	/** First-party cookie that ties a later order to an engaged conversation (attribution window). */
	public static function set_attribution_cookie( string $uuid ): void {
		$days = (int) AISR_Settings::get( 'attribution_days' );
		setcookie(
			'aisr_conv',
			$uuid . '.' . time(),
			array(
				'expires'  => time() + $days * DAY_IN_SECONDS,
				'path'     => COOKIEPATH ? COOKIEPATH : '/',
				'domain'   => COOKIE_DOMAIN,
				'secure'   => is_ssl(),
				'httponly' => true,
				'samesite' => 'Lax',
			)
		);
	}

	public static function chat( WP_REST_Request $req ) {
		$s = AISR_Settings::all();
		if ( empty( $s['enabled'] ) || '' === AISR_Settings::api_key() ) {
			return new WP_Error( 'aisr_disabled', 'chat disabled', array( 'status' => 503 ) );
		}
		if ( 'all' !== $s['visibility'] && ! current_user_can( 'manage_woocommerce' ) ) {
			return new WP_Error( 'aisr_test_mode', 'chat is in test mode', array( 'status' => 403 ) );
		}
		if ( self::rate_limited( 'chat', 40, HOUR_IN_SECONDS ) ) {
			return new WP_Error( 'aisr_rate', 'too many messages', array( 'status' => 429 ) );
		}

		$message = trim( sanitize_textarea_field( (string) $req->get_param( 'message' ) ) );
		if ( '' === $message ) {
			return new WP_Error( 'aisr_empty', 'empty message', array( 'status' => 400 ) );
		}
		$message = mb_substr( $message, 0, 600 );
		$page    = self::clean_page( $req->get_param( 'page' ) );
		$visitor = AISR_Privacy::visitor_hash( sanitize_text_field( (string) $req->get_param( 'visitor' ) ) );
		$uuid    = sanitize_text_field( (string) $req->get_param( 'conversation_id' ) );
		$opener  = sanitize_text_field( (string) $req->get_param( 'opener' ) );

		AISR_Knowledge::record_topic( (int) $page['product_id'], $message ); // What shoppers ask about each product.

		// The visitor's cart (for coupons, leads and context).
		if ( function_exists( 'wc_load_cart' ) ) {
			wc_load_cart();
		}

		$conv = $uuid ? AISR_DB::get_conversation( $uuid ) : null;
		if ( $conv && $conv['visitor'] !== $visitor ) {
			$conv = null; // Never continue someone else's conversation.
		}
		if ( ! $conv ) {
			$conv = AISR_DB::create_conversation(
				array(
					'visitor'     => $visitor,
					'grp'         => self::clean_group( $req->get_param( 'grp' ) ),
					'trigger_key' => sanitize_key( (string) $req->get_param( 'trigger' ) ),
					'page_type'   => $page['type'],
					'product_id'  => $page['product_id'],
				)
			);
		}
		if ( (int) $conv['user_turns'] >= 30 ) {
			return rest_ensure_response(
				array(
					'conversation_id' => $conv['uuid'],
					'bubbles'         => array( 'השיחה ארוכה מאוד. כדי לא לפספס כלום, הכי טוב להמשיך עם הצוות.' ),
					'cards'           => array(),
					'replies'         => array(),
					'actions'         => array(),
				)
			);
		}

		// A photo from the shopper (resized in the browser): jpeg/png/webp data URL, at most ~1.5 MB.
		$image = null;
		$raw   = (string) $req->get_param( 'image' );
		if ( '' !== $raw ) {
			if ( self::rate_limited( 'image', 8, HOUR_IN_SECONDS ) ) {
				return new WP_Error( 'aisr_rate', 'too many photos', array( 'status' => 429 ) );
			}
			if ( strlen( $raw ) > 2100000 || ! preg_match( '#^data:(image/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$#', $raw, $m ) ) {
				return new WP_Error( 'aisr_image', 'bad image', array( 'status' => 400 ) );
			}
			$image = array( 'type' => $m[1], 'data' => $m[2] );
		}

		$result = AISR_Claude::chat( $conv, $message, $page, $opener, $image ); // The latest proactive message, also mid-conversation.
		self::set_attribution_cookie( $conv['uuid'] );

		return rest_ensure_response(
			array(
				'conversation_id' => $conv['uuid'],
				'bubbles'         => $result['bubbles'],
				'cards'           => $result['cards'],
				'replies'         => $result['replies'],
				'actions'         => $result['actions'],
			)
		);
	}

	/** The options sheet a product card opens (colors, sizes, option fields), to add to the cart from the chat. */
	/**
	 * A voice message from the chat: the raw recording in the body (audio/webm or audio/mp4 from iPhone), sent to
	 * the transcription service and returned as text. Browsers on iPhone cannot turn speech into text themselves.
	 * The audio is not stored anywhere on this site; only the text goes on, as a normal chat message.
	 */
	public static function voice( WP_REST_Request $req ) {
		$s   = AISR_Settings::all();
		$key = AISR_Settings::stt_key();
		if ( empty( $s['enabled'] ) || empty( $s['ui_voice'] ) || '' === $key ) {
			return new WP_Error( 'aisr_disabled', 'voice disabled', array( 'status' => 503 ) );
		}
		if ( 'all' !== $s['visibility'] && ! current_user_can( 'manage_woocommerce' ) ) {
			return new WP_Error( 'aisr_test_mode', 'chat is in test mode', array( 'status' => 403 ) );
		}
		$type = strtolower( trim( explode( ';', (string) $req->get_header( 'content_type' ) )[0] ) );
		$ext  = array(
			'audio/webm' => 'webm',
			'audio/mp4'  => 'mp4',
			'audio/x-m4a' => 'm4a',
			'audio/aac'  => 'mp4',
			'audio/ogg'  => 'ogg',
			'audio/mpeg' => 'mp3',
			'audio/wav'  => 'wav',
		);
		if ( ! isset( $ext[ $type ] ) ) {
			return new WP_Error( 'aisr_type', 'unsupported audio', array( 'status' => 415 ) );
		}
		$audio = (string) $req->get_body();
		$len   = strlen( $audio );
		if ( $len < 800 ) {
			return new WP_Error( 'aisr_short', 'recording too short', array( 'status' => 400 ) );
		}
		if ( $len > 4 * MB_IN_BYTES ) {
			return new WP_Error( 'aisr_big', 'recording too long', array( 'status' => 413 ) );
		}
		if ( self::rate_limited( 'voice', 20, HOUR_IN_SECONDS ) ) {
			return new WP_Error( 'aisr_rate', 'too many recordings', array( 'status' => 429 ) );
		}

		// multipart/form-data by hand: wp_remote_post has no file upload helper.
		$b     = 'aisr' . wp_generate_password( 24, false );
		$part  = static function ( string $name, string $value ) use ( $b ): string {
			return "--{$b}\r\nContent-Disposition: form-data; name=\"{$name}\"\r\n\r\n{$value}\r\n";
		};
		$hint  = mb_substr( 'שיחה עם חנות קרמיקה בעברית. ' . get_bloginfo( 'name' ) . '. ספל, ספלים, כוס, קערה, צלחת, סדנה, סט, מתנה, משלוח, חנוכה.', 0, 300 );
		$body  = $part( 'model', 'gpt-4o-mini-transcribe' ) . $part( 'language', 'he' ) . $part( 'response_format', 'json' ) . $part( 'prompt', $hint );
		$body .= "--{$b}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.{$ext[ $type ]}\"\r\nContent-Type: {$type}\r\n\r\n" . $audio . "\r\n--{$b}--\r\n";
		$res   = wp_remote_post(
			'https://api.openai.com/v1/audio/transcriptions',
			array(
				'timeout' => 30,
				'headers' => array(
					'Authorization' => 'Bearer ' . $key,
					'Content-Type'  => 'multipart/form-data; boundary=' . $b,
				),
				'body'    => $body,
			)
		);
		if ( is_wp_error( $res ) ) {
			return new WP_Error( 'aisr_stt', 'transcription unavailable', array( 'status' => 502 ) );
		}
		$code = (int) wp_remote_retrieve_response_code( $res );
		$data = json_decode( (string) wp_remote_retrieve_body( $res ), true );
		if ( 200 !== $code || ! is_array( $data ) ) {
			// The provider's message can name the key problem; keep it for the admin, never send it to the visitor.
			update_option( 'aisr_stt_last_error', array( 'time' => time(), 'code' => $code, 'msg' => mb_substr( (string) ( $data['error']['message'] ?? '' ), 0, 200 ) ), false );
			return new WP_Error( 'aisr_stt', 'transcription failed', array( 'status' => 502 ) );
		}
		$text = mb_substr( trim( sanitize_textarea_field( (string) ( $data['text'] ?? '' ) ) ), 0, 600 );
		return rest_ensure_response( array( 'text' => $text ) );
	}

	public static function sheet( WP_REST_Request $req ) {
		if ( self::rate_limited( 'sheet', 120, HOUR_IN_SECONDS ) ) {
			return new WP_Error( 'aisr_rate', 'too many requests', array( 'status' => 429 ) );
		}
		$p = wc_get_product( absint( $req->get_param( 'product_id' ) ) );
		if ( $p && $p->is_type( 'variation' ) ) {
			$p = wc_get_product( $p->get_parent_id() );
		}
		if ( ! $p || 'publish' !== $p->get_status() || 'hidden' === $p->get_catalog_visibility() && ! $p->is_visible() || AISR_Knowledge::is_workshop( $p->get_id() ) ) {
			return new WP_Error( 'aisr_not_found', 'not found', array( 'status' => 404 ) );
		}
		$sheet = AISR_Knowledge::choice_sheet( $p );
		unset( $sheet['unmatched'] );
		$sheet['url'] = get_permalink( $p->get_id() );
		return rest_ensure_response( $sheet );
	}

	/** A rating of the conversation, or a problem report from the chat menu. Kept for the dashboard. */
	public static function feedback( WP_REST_Request $req ) {
		$kind = sanitize_key( (string) $req->get_param( 'kind' ) );
		if ( ! in_array( $kind, array( 'up', 'down', 'report' ), true ) ) {
			return new WP_Error( 'aisr_type', 'bad kind', array( 'status' => 400 ) );
		}
		if ( self::rate_limited( 'feedback', 'report' === $kind ? 5 : 20, HOUR_IN_SECONDS ) ) {
			return new WP_Error( 'aisr_rate', 'too many requests', array( 'status' => 429 ) );
		}
		$visitor = AISR_Privacy::visitor_hash( sanitize_text_field( (string) $req->get_param( 'visitor' ) ) );
		$uuid    = sanitize_text_field( (string) $req->get_param( 'conversation_id' ) );
		$conv    = $uuid ? AISR_DB::get_conversation( $uuid ) : null;
		if ( $conv && $conv['visitor'] !== $visitor ) {
			$uuid = ''; // Only the visitor's own conversation.
		}
		$text = mb_substr( sanitize_textarea_field( (string) $req->get_param( 'text' ) ), 0, 500 );
		$url  = esc_url_raw( (string) $req->get_param( 'url' ) );
		if ( $url && wp_parse_url( $url, PHP_URL_HOST ) !== wp_parse_url( home_url(), PHP_URL_HOST ) ) {
			$url = '';
		}
		if ( 'report' === $kind && '' === trim( $text ) ) {
			return new WP_Error( 'aisr_empty', 'empty report', array( 'status' => 400 ) );
		}
		$list = (array) get_option( 'aisr_feedback', array() );
		// One rating per conversation: a second tap changes it.
		if ( 'report' !== $kind && $uuid ) {
			$list = array_values( array_filter( $list, static fn( $f ) => ! ( ( $f['conv'] ?? '' ) === $uuid && 'report' !== ( $f['kind'] ?? '' ) ) ) );
		}
		array_unshift( $list, array( 'kind' => $kind, 'text' => $text, 'conv' => $uuid, 'url' => $url, 't' => time() ) );
		update_option( 'aisr_feedback', array_slice( $list, 0, 300 ), false );
		if ( 'report' === $kind ) {
			$to = AISR_Settings::get( 'handoff_email' ) ?: get_option( 'admin_email' );
			wp_mail( $to, 'דיווח על תקלה מהצ\'אט באתר', $text . "\n\n" . ( $url ? 'עמוד: ' . $url . "\n" : '' ) . ( $uuid ? 'שיחה: ' . $uuid : '' ) );
		}
		return rest_ensure_response( array( 'ok' => true ) );
	}

	public static function event( WP_REST_Request $req ) {
		if ( self::rate_limited( 'event', 200, HOUR_IN_SECONDS ) ) {
			return new WP_Error( 'aisr_rate', 'too many events', array( 'status' => 429 ) );
		}
		$type = sanitize_key( (string) $req->get_param( 'type' ) );
		if ( ! in_array( $type, self::EVENT_TYPES, true ) ) {
			return new WP_Error( 'aisr_type', 'bad type', array( 'status' => 400 ) );
		}
		$page    = self::clean_page( $req->get_param( 'page' ) );
		$visitor = AISR_Privacy::visitor_hash( sanitize_text_field( (string) $req->get_param( 'visitor' ) ) );
		$uuid    = sanitize_text_field( (string) $req->get_param( 'conversation_id' ) );

		AISR_DB::add_event(
			array(
				'visitor'     => $visitor,
				'conv_uuid'   => $uuid,
				'type'        => $type,
				'trigger_key' => sanitize_key( (string) $req->get_param( 'trigger' ) ),
				'page_type'   => $page['type'],
				'product_id'  => $page['product_id'],
				'grp'         => self::clean_group( $req->get_param( 'grp' ) ),
			)
		);

		// A click on a card or an add-to-cart from the chat counts as engagement.
		if ( $uuid && in_array( $type, array( 'clicked', 'add_to_cart', 'coupon_applied' ), true ) ) {
			$conv = AISR_DB::get_conversation( $uuid );
			if ( $conv && $conv['visitor'] === $visitor ) {
				AISR_DB::update_conversation( $uuid, array( 'engaged' => 1 ) );
				self::set_attribution_cookie( $uuid );
			}
		}
		return rest_ensure_response( array( 'ok' => true ) );
	}
}

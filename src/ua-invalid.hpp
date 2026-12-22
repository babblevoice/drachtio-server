#ifndef __UA_INVALID_DATA_HPP__
#define __UA_INVALID_DATA_HPP__

#include <algorithm>

#include <time.h>

#include <sofia-sip/nta.h>
#include <sofia-sip/sip.h>
#include <sofia-sip/url.h>
#include <sofia-sip/nta_tport.h>
#include <sofia-sip/tport.h>

#include "drachtio.h"

namespace drachtio {

  class UaInvalidData {
    public: 
      /* The connection a client sent a REGISTER or SUBSCRIBE on, keyed by the
         user, host and port of its Contact (see makeUri), so that a request
         later sent to that Contact can be sent down the same connection. */
      UaInvalidData(const url_t* contact, int expires, tport_t* tp ) : m_tp(tp) {
        memset(m_szUser, 0, URI_LEN);
        memset(m_szHost, 0, URI_LEN);
        memset(m_szPort, 0, URI_LEN);
        const char* szUser = contact->url_user;
        const char* szHost = contact->url_host;
        const char* szPort = url_port(contact);
        if (szUser) memcpy( m_szUser, szUser, std::min(URI_LEN - 1, (int) strlen(szUser))) ;
        if (szHost) memcpy( m_szHost, szHost, std::min(URI_LEN - 1, (int) strlen(szHost))) ;
        if (szPort) memcpy( m_szPort, szPort, std::min(URI_LEN - 1, (int) strlen(szPort))) ;
        time(&m_expires) ;
        m_expires += expires ;
        tport_ref(m_tp) ;

      }
      ~UaInvalidData() {
        tport_unref(m_tp) ;
      }
      UaInvalidData& operator=( const UaInvalidData& ua ) {
        memset(m_szUser, 0, URI_LEN);
        memset(m_szHost, 0, URI_LEN);
        memset(m_szPort, 0, URI_LEN);
        if (::strlen(ua.m_szUser)) strcpy(m_szUser, ua.m_szUser) ;
        strcpy(m_szHost, ua.m_szHost) ;
        strcpy(m_szPort, ua.m_szPort) ;
        m_expires = ua.m_expires ;
        tport_ref(m_tp) ;   
        return *this ;       
      }

      void getUri( string& uri ) {
        makeUri( m_szUser, m_szHost, m_szPort, uri ) ;
      }

      /* The key a cached connection is found by: user@host:port, with the
         port url_port() gives (the default port when the URI gives none and
         its host is an address). The port is part of it so that a Contact on
         another port of the same host, such as another client's, is not taken
         for this one. */
      static void makeUri( const char* user, const char* host, const char* port, string& uri ) {
        uri = "" ;
        if (user && ::strlen(user)) {
          uri.append( user ) ;
          uri.append( "@" ) ;
        }
        if (host) uri.append( host ) ;
        if (port && ::strlen(port)) {
          uri.append( ":" ) ;
          uri.append( port ) ;
        }
      }
      static void makeUri( const url_t* url, string& uri ) {
        makeUri( url->url_user, url->url_host, url_port(url), uri ) ;
      }
      tport_t* getTport(void) { return m_tp; }
      void setTport(tport_t* tp);
      bool isExpired(void) {
        return m_expires < time(0) ;
      }
      void extendExpires(int expires) ;
    private:
      // not allowed
      UaInvalidData() {}

      char m_szUser[URI_LEN] ;
      char m_szHost[URI_LEN] ;
      char m_szPort[URI_LEN] ;
      time_t m_expires ;
      tport_t* m_tp ;
  } ;

}

#endif